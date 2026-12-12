//! Private local transport for the application's short-lived Git credential broker.
//! The kernel supplies peer identity; request contents never establish ownership.
use anyhow::{bail, Context, Result};
use std::{
    fs,
    io,
    mem::{size_of, MaybeUninit},
    os::{
        fd::AsRawFd,
        unix::{ffi::OsStrExt, fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt}},
    },
    path::{Path, PathBuf},
    time::Duration,
};

pub(crate) type Stream = std::os::unix::net::UnixStream;
const ERROR: &str = "Güvenli Git bağlantısı kurulamadı.";

struct OwnedPath {
    path: PathBuf,
    device: u64,
    inode: u64,
}
impl OwnedPath {
    fn new(path: PathBuf) -> io::Result<Self> {
        let metadata = fs::symlink_metadata(&path)?;
        Ok(Self { path, device: metadata.dev(), inode: metadata.ino() })
    }
    fn unchanged(&self) -> bool {
        fs::symlink_metadata(&self.path)
            .is_ok_and(|m| m.dev() == self.device && m.ino() == self.inode)
    }
}

pub(crate) struct Listener {
    listener: std::os::unix::net::UnixListener,
    directory: OwnedPath,
    socket: OwnedPath,
}
impl Listener {
    pub(crate) fn new() -> Result<Self> {
        Self::bind("wf-git-", uuid::Uuid::new_v4())
    }
    pub(crate) fn for_rest(id: uuid::Uuid) -> Result<Self> {
        Self::bind("wf-rest-", id)
    }
    fn bind(prefix: &str, id: uuid::Uuid) -> Result<Self> {
        // macOS sockaddr_un has only 104 path bytes. Never use a long or
        // caller-controlled TMPDIR; create an exclusive directory in /tmp.
        let directory = PathBuf::from("/tmp").join(format!("{prefix}{id}"));
        fs::DirBuilder::new().mode(0o700).create(&directory).context(ERROR)?;
        let directory = OwnedPath::new(directory).context(ERROR)?;
        let path = directory.path.join("broker.sock");
        let result = (|| {
            validate_directory(&directory.path)?;
            let listener = std::os::unix::net::UnixListener::bind(&path).context(ERROR)?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).context(ERROR)?;
            listener.set_nonblocking(true).context(ERROR)?;
            let socket = OwnedPath::new(path.clone()).context(ERROR)?;
            Ok((listener, socket))
        })();
        match result {
            Ok((listener, socket)) => Ok(Self { listener, directory, socket }),
            Err(error) => {
                // The directory is exclusively owned, and cleanup is never recursive.
                if directory.unchanged() {
                    let _ = fs::remove_file(path);
                    let _ = fs::remove_dir(&directory.path);
                }
                Err(error)
            }
        }
    }
    pub(crate) fn endpoint(&self) -> String {
        self.socket.path.to_string_lossy().into_owned()
    }
    pub(crate) fn accept(&self) -> io::Result<(Stream, u32)> {
        let (stream, _) = self.listener.accept()?;
        let pid = peer(&stream)?;
        configure(&stream)?;
        Ok((stream, pid))
    }
}
impl Drop for Listener {
    fn drop(&mut self) {
        if self.directory.unchanged() {
            if self.socket.unchanged() { let _ = fs::remove_file(&self.socket.path); }
            let _ = fs::remove_dir(&self.directory.path);
        }
    }
}

fn validate_directory(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path).context(ERROR)?;
    if !metadata.is_dir() || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o777 != 0o700
    {
        bail!(ERROR);
    }
    Ok(())
}
fn configure(stream: &Stream) -> io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))
}
pub(crate) fn peer(stream: &Stream) -> io::Result<u32> {
    let mut uid: libc::uid_t = 0;
    let mut gid: libc::gid_t = 0;
    if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if uid != unsafe { libc::geteuid() } {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, ERROR));
    }
    let mut pid: libc::pid_t = 0;
    let mut length = size_of::<libc::pid_t>() as libc::socklen_t;
    if unsafe {
        libc::getsockopt(stream.as_raw_fd(), libc::SOL_LOCAL, libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(), &mut length)
    } != 0 {
        return Err(io::Error::last_os_error());
    }
    if length as usize != size_of::<libc::pid_t>() || pid <= 0 {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, ERROR));
    }
    Ok(pid as u32)
}
pub(crate) fn connect(endpoint: &str) -> Result<Stream> {
    connect_local(endpoint, "wf-git-")
}
pub(crate) fn connect_rest(id: uuid::Uuid) -> Result<Stream> {
    connect_local(&format!("/tmp/wf-rest-{id}/broker.sock"), "wf-rest-")
}
fn connect_local(endpoint: &str, prefix: &str) -> Result<Stream> {
    let path = Path::new(endpoint);
    let parent = path.parent().context(ERROR)?;
    if !path.is_absolute() || endpoint.as_bytes().len() >= 104
        || path.file_name().is_none_or(|name| name != "broker.sock")
        || parent.parent() != Some(Path::new("/tmp"))
        || parent.file_name().and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix(prefix))
            .is_none_or(|id| uuid::Uuid::parse_str(id).is_err())
    {
        bail!(ERROR);
    }
    validate_directory(parent)?;
    let metadata = fs::symlink_metadata(path).context(ERROR)?;
    if !metadata.file_type().is_socket() || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o777 != 0o600
    {
        bail!(ERROR);
    }
    let stream = Stream::connect(path).context(ERROR)?;
    peer(&stream).context(ERROR)?;
    configure(&stream).context(ERROR)?;
    Ok(stream)
}

pub(crate) struct Process {
    pub parent: u32,
    pub executable: PathBuf,
}
fn info(pid: i32) -> Option<libc::proc_bsdinfo> {
    let mut value = MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = size_of::<libc::proc_bsdinfo>() as i32;
    let count = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, value.as_mut_ptr().cast(), size) };
    (count == size).then(|| unsafe { value.assume_init() })
}
pub(crate) fn process(pid: u32) -> Option<Process> {
    let pid = i32::try_from(pid).ok().filter(|pid| *pid > 0)?;
    let before = info(pid)?;
    if before.pbi_uid != unsafe { libc::geteuid() } || before.pbi_status == 5 { return None; }
    let mut buffer = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let count = unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    if count <= 0 || count as usize >= buffer.len() { return None; }
    let bytes = buffer.split(|byte| *byte == 0).next()?;
    let executable = PathBuf::from(std::ffi::OsStr::from_bytes(bytes));
    let after = info(pid)?;
    // Do not combine an earlier process's parent with a reused PID's executable.
    if !executable.is_absolute() || before.pbi_pid != after.pbi_pid
        || before.pbi_ppid != after.pbi_ppid || before.pbi_uid != after.pbi_uid
        || before.pbi_start_tvsec != after.pbi_start_tvsec
        || before.pbi_start_tvusec != after.pbi_start_tvusec || after.pbi_status == 5
    { return None; }
    Some(Process { parent: after.pbi_ppid, executable })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::{Read, Write}, process::Command, time::Instant};

    fn accepted(listener: &Listener) -> (Stream, u32) {
        let end = Instant::now() + Duration::from_secs(5);
        loop {
            match listener.accept() {
                Ok(value) => return value,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < end, "private peer did not connect");
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => panic!("private peer identity rejected"),
            }
        }
    }
    #[test]
    fn private_permissions_nonblocking_timeouts_and_owned_cleanup() {
        let listener = Listener::new().unwrap();
        let endpoint = listener.endpoint();
        let path = Path::new(&endpoint);
        let directory = path.parent().unwrap().to_owned();
        assert_eq!(fs::symlink_metadata(&directory).unwrap().mode() & 0o777, 0o700);
        assert_eq!(fs::symlink_metadata(path).unwrap().mode() & 0o777, 0o600);
        assert!(endpoint.len() < 104);
        assert!(matches!(listener.accept(), Err(error) if error.kind() == io::ErrorKind::WouldBlock));
        let client = connect(&endpoint).unwrap();
        let (server, pid) = accepted(&listener);
        assert_eq!(pid, std::process::id());
        for stream in [&client, &server] {
            assert_eq!(stream.read_timeout().unwrap(), Some(Duration::from_secs(2)));
            assert_eq!(stream.write_timeout().unwrap(), Some(Duration::from_secs(2)));
        }
        drop(server);drop(client);drop(listener);
        assert!(!path.exists());assert!(!directory.exists());
    }
    #[test]
    fn client_rejects_untrusted_paths_and_permissions() {
        let listener = Listener::new().unwrap();
        let endpoint = listener.endpoint();
        for value in ["relative/broker.sock", "/tmp/broker.sock", "/tmp/wf-git-invalid/broker.sock"] {
            assert!(connect(value).is_err());
        }
        let parent = Path::new(&endpoint).parent().unwrap();
        fs::set_permissions(parent, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(connect(&endpoint).is_err());
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&endpoint, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(connect(&endpoint).is_err());
    }
    #[test]
    fn cleanup_does_not_remove_a_replaced_socket() {
        let listener = Listener::new().unwrap();
        let endpoint = listener.endpoint();
        fs::remove_file(&endpoint).unwrap();fs::write(&endpoint, b"synthetic replacement").unwrap();
        drop(listener);
        assert_eq!(fs::read(&endpoint).unwrap(), b"synthetic replacement");
        fs::remove_file(&endpoint).unwrap();fs::remove_dir(Path::new(&endpoint).parent().unwrap()).unwrap();
    }
    #[test]
    fn kernel_peer_pid_and_process_parent_match_a_real_child() {
        let listener = Listener::new().unwrap();
        let test = format!("{}::peer_client", module_path!().split_once("::").unwrap().1);
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", &test])
            .env("WORKFLOW_CHANNEL_TEST_ENDPOINT", listener.endpoint())
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).spawn().unwrap();
        let (mut stream, pid) = accepted(&listener);
        assert_eq!(pid, child.id());
        let identity = process(pid).unwrap();
        assert_eq!(identity.parent, std::process::id());
        assert_eq!(fs::canonicalize(identity.executable).unwrap(), fs::canonicalize(std::env::current_exe().unwrap()).unwrap());
        let mut byte = [0];stream.read_exact(&mut byte).unwrap();assert_eq!(byte, [17]);
        stream.write_all(&[23]).unwrap();assert!(child.wait().unwrap().success());
        assert!(process(pid).is_none());assert!(process(0).is_none());assert!(process(u32::MAX).is_none());
    }
    #[test]
    #[ignore = "spawned by the kernel peer identity test"]
    fn peer_client() {
        let mut stream = connect(&std::env::var("WORKFLOW_CHANNEL_TEST_ENDPOINT").unwrap()).unwrap();
        stream.write_all(&[17]).unwrap();let mut byte = [0];stream.read_exact(&mut byte).unwrap();assert_eq!(byte, [23]);
    }
}
