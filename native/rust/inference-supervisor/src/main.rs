//! Linux supervisor for one repository-authored fixture request.
//! Worker output remains untrusted v1 frames. Only this process reports teardown via exit status.
#![forbid(unsafe_code)]

use std::{
    env,
    io::{self, BufRead, Read, Write},
    path::Path,
    process::{self, Child, Command, ExitStatus, Stdio},
    sync::mpsc::{self, Receiver, TryRecvError},
    thread,
    time::{Duration, Instant},
};

const MAX_FRAME: u64 = 65_536;
const WATCH: Duration = Duration::from_secs(3);
const REAP: Duration = Duration::from_millis(400);
const POLL: Duration = Duration::from_millis(5);
const REFUSED: i32 = 70;
const FAILED_REAPED: i32 = 71;
const STOPPED_REAPED: i32 = 72;
const UNKNOWN: i32 = 74;

fn path(value: &str) -> bool {
    Path::new(value).is_absolute() && Path::new(value).is_file()
}

fn wait_child(child: &mut Child, deadline: Instant) -> Option<ExitStatus> {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(POLL),
            _ => return None,
        }
    }
}

fn stop(child: &mut Child) -> i32 {
    // A concurrent natural exit can make kill fail. Only a wait status can confirm exit.
    let _ = child.kill();
    if wait_child(child, Instant::now() + REAP).is_some() {
        STOPPED_REAPED
    } else {
        UNKNOWN
    }
}

fn receive() -> (Receiver<Vec<u8>>, Receiver<()>) {
    let (frame_tx, frame_rx) = mpsc::sync_channel(1);
    let (cancel_tx, cancel_rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut frame = Vec::new();
        if (&mut stdin)
            .take(MAX_FRAME)
            .read_until(b'\n', &mut frame)
            .is_ok()
            && frame.ends_with(b"\n")
            && frame_tx.send(frame).is_ok()
        {
            // The profile is one request per process. Any more data, or host EOF, stops it.
            let _ = stdin.read(&mut [0]);
            let _ = cancel_tx.send(());
        }
    });
    (frame_rx, cancel_rx)
}

fn supervise(python: &str, worker: &str) -> i32 {
    if !cfg!(target_os = "linux") || !path(python) || !path(worker) {
        return REFUSED;
    }
    let deadline = Instant::now() + WATCH;
    let (frames, cancel) = receive();
    let Ok(frame) = frames.recv_timeout(WATCH) else {
        return REFUSED;
    };
    if !matches!(cancel.try_recv(), Err(TryRecvError::Empty)) {
        return REFUSED;
    }

    // Neither helper forks. The child PID remains the one waiting on the worker image.
    // unshare refuses instead of executing if the kernel denies a fresh network namespace.
    let started = Command::new("/usr/bin/unshare")
        .args([
            "--user",
            "--map-root-user",
            "--net",
            "--",
            "/usr/bin/setpriv",
            "--pdeathsig",
            "KILL",
            "--",
            "/usr/bin/prlimit",
            "--as=268435456",
            "--cpu=2",
            "--nofile=32",
            "--",
            python,
            "-I",
            "-B",
            worker,
        ])
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = started else {
        return REFUSED;
    };
    let Some(mut input) = child.stdin.take() else {
        return stop(&mut child);
    };
    // Bound a possibly blocked pipe write by keeping it off the supervision loop.
    thread::spawn(move || {
        let _ = input.write_all(&frame);
        // Keep the worker's stdin open until the supervisor terminates it or the worker exits.
        thread::park();
    });

    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return 0,
            Ok(Some(_)) => return FAILED_REAPED,
            Ok(None) => {}
            Err(_) => return stop(&mut child),
        }
        if Instant::now() >= deadline || !matches!(cancel.try_recv(), Err(TryRecvError::Empty)) {
            return stop(&mut child);
        }
        thread::sleep(POLL);
    }
}

fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    process::exit(match args.as_slice() {
        [python, worker] => supervise(python, worker),
        _ => REFUSED,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn stopped_child_has_a_wait_status() {
        let mut child = Command::new("/bin/sleep").arg("60").spawn().unwrap();
        assert_eq!(stop(&mut child), STOPPED_REAPED);
        assert!(child.try_wait().unwrap().is_some());
    }

    #[test]
    fn arbitrary_relative_executable_is_refused() {
        assert_eq!(supervise("python3", "worker.py"), REFUSED);
    }
}
