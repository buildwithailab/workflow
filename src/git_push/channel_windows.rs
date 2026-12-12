//! Loopback-only broker. The TCP owner table supplies the peer PID; a claimed
//! PID in request JSON is never accepted as process authentication.
use anyhow::{bail, Result};
use std::{io,net::{Ipv4Addr,TcpListener,TcpStream},path::PathBuf,time::Duration};
pub(crate) type Stream=TcpStream;
pub(crate) struct Listener(TcpListener);
impl Listener {
    pub(crate) fn new()->Result<Self>{let s=TcpListener::bind((Ipv4Addr::LOCALHOST,0))?;s.set_nonblocking(true)?;Ok(Self(s))}
    pub(crate) fn endpoint(&self)->String{self.0.local_addr().unwrap().to_string()}
    pub(crate) fn accept(&self)->io::Result<(Stream,u32)>{
        let(s,peer)=self.0.accept()?;
        s.set_read_timeout(Some(Duration::from_secs(2)))?;s.set_write_timeout(Some(Duration::from_secs(2)))?;
        let pid=peer_pid(peer.port(),self.0.local_addr()?.port()).map_err(|_|io::Error::other("Git credential peer unavailable"))?;
        Ok((s,pid))
    }
}
pub(crate) fn connect(endpoint:&str)->Result<Stream>{
    let addr:std::net::SocketAddr=endpoint.parse()?;
    if addr.ip()!=std::net::IpAddr::V4(Ipv4Addr::LOCALHOST)||addr.port()==0{bail!("Git credential endpoint rejected")}
    let s=TcpStream::connect_timeout(&addr,Duration::from_secs(2))?;
    s.set_read_timeout(Some(Duration::from_secs(3)))?;s.set_write_timeout(Some(Duration::from_secs(2)))?;Ok(s)
}
pub(crate) fn peer_pid(local_port:u16,remote_port:u16)->Result<u32>{
    use windows::Win32::{Foundation::ERROR_INSUFFICIENT_BUFFER,NetworkManagement::IpHelper::*,Networking::WinSock::AF_INET};
    let mut size=0;
    for _ in 0..4{
        let mut data=vec![0u32;(size as usize).div_ceil(4)];
        if data.len()>1024*1024{bail!("TCP owner table exceeds budget")}
        let result=unsafe{GetExtendedTcpTable((!data.is_empty()).then(||data.as_mut_ptr().cast()),&mut size,false,AF_INET.0 as u32,TCP_TABLE_OWNER_PID_ALL,0)};
        if result==ERROR_INSUFFICIENT_BUFFER.0{continue}if result!=0{bail!("TCP owner unavailable")}
        let count=data.first().copied().unwrap_or(0) as usize;
        let offset=std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID,table);let stride=std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
        for i in 0..count.min(std::mem::size_of_val(&*data).saturating_sub(offset)/stride){
            let row=unsafe{data.as_ptr().cast::<u8>().add(offset+i*stride).cast::<MIB_TCPROW_OWNER_PID>().read_unaligned()};
            if u16::from_be(row.dwLocalPort as u16)==local_port&&u16::from_be(row.dwRemotePort as u16)==remote_port
                &&Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes())==Ipv4Addr::LOCALHOST&&Ipv4Addr::from(row.dwRemoteAddr.to_ne_bytes())==Ipv4Addr::LOCALHOST{return Ok(row.dwOwningPid)}
        }
        bail!("TCP peer unavailable")
    }
    bail!("TCP owner unavailable")
}
pub(crate) struct Process{pub parent:u32,pub executable:PathBuf}
pub(crate) fn process(pid:u32)->Option<Process>{
    use windows::{core::PWSTR,Win32::{Foundation::CloseHandle,System::{Diagnostics::ToolHelp::*,Threading::*}}};
    unsafe{
        let snapshot=CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS,0).ok()?;
        let mut row=PROCESSENTRY32W{dwSize:std::mem::size_of::<PROCESSENTRY32W>() as u32,..Default::default()};
        let mut found=None;
        if Process32FirstW(snapshot,&mut row).is_ok(){loop{if row.th32ProcessID==pid{found=Some(row.th32ParentProcessID);break}if Process32NextW(snapshot,&mut row).is_err(){break}}}
        let _=CloseHandle(snapshot);let parent=found?;
        let handle=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,false,pid).ok()?;
        let mut text=vec![0u16;32768];let mut len=text.len() as u32;
        let result=QueryFullProcessImageNameW(handle,PROCESS_NAME_FORMAT(0),PWSTR(text.as_mut_ptr()),&mut len);
        let _=CloseHandle(handle);result.ok()?;
        Some(Process{parent,executable:PathBuf::from(String::from_utf16(&text[..len as usize]).ok()?)})
    }
}
