//! An x86-64 seccomp policy applied before Python or any package startup code.
use std::{
    env,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

const LD_WORD: u16 = 0x20;
const JEQ: u16 = 0x15;
const JSET: u16 = 0x45;
const RET: u16 = 0x06;
const ALLOW: u32 = 0x7fff_0000;
const EPERM: u32 = 0x0005_0001;
const ENOSYS: u32 = 0x0005_0026;
const ARCH_X64: u32 = 0xc000_003e;
const CLONE_THREAD: u32 = 0x0001_0000;

fn filter_bytes() -> Vec<u8> {
    let mut bytes = vec![];
    let mut ins = |op: u16, yes: u8, no: u8, operand: u32| {
        bytes.extend(op.to_ne_bytes());
        bytes.extend([yes, no]);
        bytes.extend(operand.to_ne_bytes());
    };
    ins(LD_WORD, 0, 0, 4); // seccomp_data.arch
    ins(JEQ, 1, 0, ARCH_X64);
    ins(RET, 0, 0, EPERM);
    ins(LD_WORD, 0, 0, 0); // seccomp_data.nr
    ins(JSET, 0, 1, 0x4000_0000); // reject other x86-64 syscall ABIs
    ins(RET, 0, 0, EPERM);
    // No new sockets, process creation, externally acquired descriptors or asynchronous
    // kernel dispatch. Native inference can still use threads and ordinary file I/O.
    for syscall in [41, 53, 57, 58, 425, 426, 427, 438] {
        ins(JEQ, 0, 1, syscall);
        ins(RET, 0, 0, EPERM);
    }
    ins(JEQ, 0, 1, 435); // libc falls back from clone3 to clone for threads
    ins(RET, 0, 0, ENOSYS);
    ins(JEQ, 0, 4, 56);
    ins(LD_WORD, 0, 0, 16); // clone flags
    ins(JSET, 0, 1, CLONE_THREAD);
    ins(RET, 0, 0, ALLOW);
    ins(RET, 0, 0, EPERM);
    ins(RET, 0, 0, ALLOW);
    bytes
}

/// The directory is private while setpriv reads the filter. It contains only public policy bytes.
pub struct OfflineFilter(PathBuf);

impl OfflineFilter {
    pub fn create() -> io::Result<Self> {
        let mut random = [0; 8];
        File::open("/dev/urandom")?.read_exact(&mut random)?;
        let root = env::temp_dir().join(format!(
            "gart-inference-{}-{:016x}",
            std::process::id(),
            u64::from_ne_bytes(random)
        ));
        DirBuilder::new().mode(0o700).create(&root)?;
        let filter = Self(root);
        OpenOptions::new()
            .write(true)
            .mode(0o400)
            .create_new(true)
            .open(filter.file())?
            .write_all(&filter_bytes())?;
        Ok(filter)
    }

    pub fn file(&self) -> PathBuf {
        self.0.join(Path::new("network-and-process.bpf"))
    }
}

impl Drop for OfflineFilter {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(all(test, target_os = "linux", target_arch = "x86_64"))]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    #[ignore = "requires setpriv with seccomp-filter and a system Python"]
    fn filter_allows_threads_and_refuses_sockets_and_separate_processes() {
        let filter = OfflineFilter::create().unwrap();
        let check = r#"import errno, socket, subprocess, threading
for start in (socket.socket, socket.socketpair, lambda: subprocess.run(['/usr/bin/true'], check=True)):
    try:
        start()
    except PermissionError as error:
        assert error.errno == errno.EPERM
    else:
        raise AssertionError('policy not enforced')
seen = []
thread = threading.Thread(target=lambda: seen.append(True))
thread.start()
thread.join()
assert seen == [True]
"#;
        let result = Command::new("/usr/bin/setpriv")
            .arg("--no-new-privs")
            .arg("--seccomp-filter")
            .arg(filter.file())
            .args(["--", "/usr/bin/python3", "-I", "-B", "-S", "-c", check])
            .env_clear()
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "policy check: {}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
}
