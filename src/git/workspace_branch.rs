use super::*;

const STALE: &str = "Dal listesi değişti; listeyi yenileyip yeniden seç.";
const BUSY: &str = "Bu dal başka bir çalışma alanında açık. Başka bir dal seç veya otomatik dalı kullan.";

pub(crate) struct Selection {
    pub reference: String,
    pub branch: String,
    pub head: String,
    pub tracking: bool,
}

fn occupied(root: &Path) -> Result<BTreeSet<String>> {
    let raw = String::from_utf8(git_bytes(root, &["worktree", "list", "--porcelain", "-z"])?)
        .context("Çalışma alanı listesi okunamadı")?;
    Ok(raw.split('\0').filter_map(|part| part.strip_prefix("branch ").map(str::to_owned)).collect())
}

fn local_name(remotes: &str, reference: &str) -> Result<(String, bool)> {
    if let Some(name) = reference.strip_prefix("refs/heads/") { return Ok((name.to_owned(), false)); }
    let remote_ref = reference.strip_prefix("refs/remotes/").context("Dal seçimi geçersiz")?;
    let remote = remotes.lines().filter(|remote| remote_ref.starts_with(&format!("{remote}/")))
        .max_by_key(|remote| remote.len()).context("Uzak dalın deposu bulunamadı")?;
    Ok((remote_ref[remote.len()+1..].to_owned(), true))
}

pub(crate) fn select(root: &Path, reference: &str, expected: Option<&str>) -> Result<Selection> {
    git(root, &["check-ref-format", reference]).context("Dal seçimi geçersiz")?;
    let remotes = if reference.starts_with("refs/remotes/") { git(root, &["remote"])? } else { String::new() };
    let (branch, tracking) = local_name(&remotes, reference)?;
    // Reject checkout shorthand, option-like names and symbolic remote HEAD aliases.
    if git(root, &["check-ref-format", "--branch", &branch])? != branch
        || git(root, &["symbolic-ref", "--quiet", reference]).is_ok() { bail!("Dal seçimi geçersiz"); }
    let exact = git(root, &["for-each-ref", "--format=%(refname)", reference])?;
    if !exact.lines().any(|name| name == reference) { bail!(STALE); }
    let head = checked_ref(root, reference).context(STALE)?;
    if git(root, &["cat-file", "-t", &head])? != "commit" || expected.is_some_and(|hash| hash != head) { bail!(STALE); }
    let local_ref = format!("refs/heads/{branch}");
    if tracking && checked_ref(root, &local_ref).is_ok() {
        bail!("Bu uzak dal için yerel dal zaten var. Listeden yerel dalı seç.");
    }
    if occupied(root)?.contains(&local_ref) { bail!(BUSY); }
    Ok(Selection {reference:reference.to_owned(), branch, head, tracking})
}

fn verify_checkout_names(root: &Path) -> Result<()> {
    use unicode_normalization::UnicodeNormalization;
    let raw = git_bytes(root, &["ls-files", "-z"])?;
    if raw.len() > 16 * 1024 * 1024 { bail!("Seçili dalın dosya listesi sınırı aşıyor."); }
    let names = std::str::from_utf8(&raw).context("Seçili dalın dosya adları okunamadı.")?;
    let mut groups: HashMap<String, Vec<(String, Option<(u64,u128)>)>> = HashMap::new();
    for (count, name) in names.split('\0').filter(|name| !name.is_empty()).enumerate() {
        if count >= 100_000 { bail!("Seçili dalın dosya listesi sınırı aşıyor."); }
        let mut prefix = String::new();
        for part in name.split('/') {
            if !prefix.is_empty() { prefix.push('/'); } prefix.push_str(part);
            let folded:String = prefix.nfkc().flat_map(char::to_uppercase).collect();
            if let Some(group) = groups.get_mut(&folded) {
                if group.iter().any(|(previous,_)| previous == &prefix) { continue; }
                let identity = filesystem_identity(&root.join(&prefix)).map(|value| value.0)
                    .context("Seçili dalın çakışan dosya adları doğrulanamadı.")?;
                for (previous, previous_id) in group.iter_mut() {
                    if previous_id.is_none() { *previous_id = filesystem_identity(&root.join(previous)).map(|value| value.0); }
                    if *previous_id == Some(identity) || previous_id.is_none() {
                        bail!("Seçili dal bu diskte çakışan dosya veya klasör adları içeriyor.");
                    }
                }
                group.push((prefix.clone(),Some(identity)));
            } else {
                if groups.len() >= 200_000 { bail!("Seçili dalın dosya listesi sınırı aşıyor."); }
                groups.insert(folded,vec![(prefix.clone(),None)]);
            }
        }
    }
    Ok(())
}

impl Selection {
    pub(crate) fn add(&self, repository: &Path, destination: &Path) -> Result<()> {
        if checked_ref(repository, &self.reference)? != self.head { bail!(STALE); }
        let path = external_path(destination).to_string_lossy();
        if self.tracking {
            git(repository, &["worktree", "add", "--track", "-b", &self.branch, "--", &path, &self.reference])?;
        } else {
            // No --force or -B: Git remains the final authority for occupied branches.
            git(repository, &["worktree", "add", "--", &path, &self.branch])?;
        }
        Ok(())
    }
    pub(crate) fn verify_names(&self, workspace: &Path) -> Result<()> { verify_checkout_names(workspace) }
    pub(crate) fn verify(&self, repository: &Path, workspace: &Path) -> Result<()> {
        if checked_ref(repository, &self.reference)? != self.head
            || git(workspace, &["rev-parse", "--verify", "HEAD"])? != self.head
            || git(workspace, &["symbolic-ref", "--quiet", "HEAD"])? != format!("refs/heads/{}", self.branch) {
            bail!(STALE);
        }
        // A checkout can report success after losing case-colliding files on a
        // case-insensitive filesystem. Do not publish a baseline for that tree.
        git(workspace, &["update-index", "--really-refresh"])
            .context("Seçili dalın dosyaları eksiksiz açılamadı. Dal ve dosya adlarını kontrol et.")?;
        git(workspace, &["diff-files", "--quiet", "--ignore-submodules=none", "--"])
            .context("Seçili dalın dosyaları eksiksiz açılamadı. Dal ve dosya adlarını kontrol et.")?;
        git(workspace, &["diff-index", "--cached", "--quiet", &self.head, "--"])
            .context("Seçili dalın dosyaları eksiksiz açılamadı. Dal ve dosya adlarını kontrol et.")?;
        Ok(())
    }
}

pub(crate) fn catalog(directory: &Path) -> Result<Value> {
    let root = match worktree_root(directory) {
        Ok(root) if git(&root, &["rev-parse", "--verify", "HEAD"]).is_ok() => root,
        _ => return Ok(json!({"available":false,"branches":[]})),
    };
    let busy = occupied(&root)?;
    let rows = String::from_utf8(git_bytes(&root, &["for-each-ref",
        "--format=%(refname)%09%(objectname)%09%(objecttype)%09%(symref)", "refs/heads", "refs/remotes"])?)
        .context("Dal listesi okunamadı")?;
    // Read repository metadata once, rather than spawning Git per remote row.
    let remotes = git(&root, &["remote"])?;
    let local_refs:BTreeSet<_> = rows.lines().filter_map(|row| row.split_once('\t').map(|(name,_)|name))
        .filter(|name| name.starts_with("refs/heads/")).collect();
    let mut branches = Vec::new();
    for row in rows.lines() {
        let fields:Vec<_> = row.split('\t').collect();
        if fields.len()!=4 || fields[2]!="commit" || !fields[3].is_empty() { continue; }
        // Orphaned remote-tracking refs can remain after their remote config was
        // removed. They must not hide otherwise valid local branches.
        let Ok((branch, tracking)) = local_name(&remotes, fields[0]) else { continue; };
        let name = fields[0].strip_prefix(if tracking {"refs/remotes/"} else {"refs/heads/"}).context("Dal seçimi geçersiz")?;
        let local_exists = tracking && local_refs.contains(format!("refs/heads/{branch}").as_str());
        branches.push(json!({"ref":fields[0],"name":name,"head":fields[1],"remote":tracking,
            "inUse":busy.contains(&format!("refs/heads/{branch}")),"localExists":local_exists}));
    }
    Ok(json!({"available":true,"branches":branches}))
}
