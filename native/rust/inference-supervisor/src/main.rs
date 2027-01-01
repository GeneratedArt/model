//! Linux supervisor for one fixture or operator-approved GGUF request.
//! Worker output remains untrusted v1 frames. Only this process reports teardown via exit status.
#![forbid(unsafe_code)]

#[cfg(unix)]
mod offline;

use std::{
    env, fs,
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

struct Limits {
    address_space: u64,
    cpu_seconds: u64,
    wall: Duration,
    worker_args: Vec<String>,
    check_only: bool,
}

fn sampled_rss(pid: u32) -> Option<u64> {
    let status = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let kib = status
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))?
        .split_whitespace()
        .next()?
        .parse::<u64>()
        .ok()?;
    kib.checked_mul(1024)
}

fn supervise(python: &str, worker: &str, limits: Limits) -> i32 {
    if !cfg!(target_os = "linux") || !path(python) || !path(worker) {
        return REFUSED;
    }
    let neural = !limits.worker_args.is_empty();
    if neural && !cfg!(target_arch = "x86_64") {
        return REFUSED;
    }
    let started_at = Instant::now();
    let deadline = started_at + limits.wall;
    let input = if limits.check_only {
        None
    } else {
        let (frames, cancel) = receive();
        let Ok(frame) = frames.recv_timeout(WATCH) else {
            return REFUSED;
        };
        if !matches!(cancel.try_recv(), Err(TryRecvError::Empty)) {
            return REFUSED;
        }
        Some((frame, cancel))
    };

    let mut command = Command::new("/usr/bin/unshare");
    command.args([
        "--user",
        "--map-root-user",
        "--net",
        "--",
        "/usr/bin/setpriv",
        "--no-new-privs",
        "--pdeathsig",
        "KILL",
    ]);
    // setpriv applies the filter before Python starts. A worker cannot fork a process
    // which survives its own teardown. The fixture retains its original profile.
    #[cfg(unix)]
    let _filter = if neural {
        let Ok(filter) = offline::OfflineFilter::create() else {
            return REFUSED;
        };
        command.arg("--seccomp-filter").arg(filter.file());
        Some(filter)
    } else {
        None
    };
    let started = command
        .args([
            "--",
            "/usr/bin/prlimit",
            &format!("--as={}", limits.address_space),
            &format!("--cpu={}", limits.cpu_seconds),
            "--core=0",
            "--nofile=32",
            "--",
            python,
            "-I",
            "-B",
            worker,
        ])
        .args(limits.worker_args)
        .env_clear()
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::inherit())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = started else {
        return REFUSED;
    };
    let cancel = if let Some((frame, cancel)) = input {
        let Some(mut writer) = child.stdin.take() else {
            return stop(&mut child);
        };
        thread::spawn(move || {
            let _ = writer.write_all(&frame);
            thread::park();
        });
        Some(cancel)
    } else {
        None
    };
    let mut rss = None;
    let outcome = loop {
        if neural {
            rss = rss.max(sampled_rss(child.id()));
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break 0,
            Ok(Some(_)) => break FAILED_REAPED,
            Ok(None) => {}
            Err(_) => break stop(&mut child),
        }
        if Instant::now() >= deadline
            || cancel
                .as_ref()
                .is_some_and(|c| !matches!(c.try_recv(), Err(TryRecvError::Empty)))
        {
            break stop(&mut child);
        }
        thread::sleep(POLL);
    };
    if neural {
        // Child stderr is closed. This metadata comes from the supervisor, never the model.
        let rss_bytes = rss.map_or_else(|| "null".to_owned(), |value| value.to_string());
        eprintln!(
            r#"{{"schema":"generatedart.supervisor-readback/v1","wallMs":{},"sampledRssBytes":{},"exit":{}}}"#,
            started_at.elapsed().as_millis(),
            rss_bytes,
            outcome,
        );
    }
    outcome
}

fn fixture_limits() -> Limits {
    Limits {
        address_space: 268_435_456,
        cpu_seconds: 2,
        wall: WATCH,
        worker_args: vec![],
        check_only: false,
    }
}

fn neural_limits(args: &[String]) -> Option<Limits> {
    let [profile, weights, namespace, version, runtime_digest, memory, wall, rest @ ..] = args
    else {
        return None;
    };
    let check_only = profile == "--gguf-check" && rest.len() == 1;
    if !(check_only || profile == "--gguf" && rest.is_empty()) || !path(weights) {
        return None;
    }
    let address_space = memory.parse::<u64>().ok()?;
    let wall_ms = wall.parse::<u64>().ok()?;
    if !(536_870_912..=17_179_869_184).contains(&address_space)
        || !(1_000..=300_000).contains(&wall_ms)
    {
        return None;
    }
    let mut worker_args = vec![
        profile.clone(),
        weights.clone(),
        namespace.clone(),
        version.clone(),
        runtime_digest.clone(),
    ];
    worker_args.extend_from_slice(rest);
    Some(Limits {
        address_space,
        cpu_seconds: wall_ms.div_ceil(1000),
        wall: Duration::from_millis(wall_ms),
        worker_args,
        check_only,
    })
}

fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    process::exit(match args.as_slice() {
        [python, worker] => supervise(python, worker, fixture_limits()),
        [python, worker, rest @ ..] => match neural_limits(rest) {
            Some(limits) => supervise(python, worker, limits),
            None => REFUSED,
        },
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
    fn native_profile_has_an_explicit_and_bounded_envelope() {
        let local_file = env::current_exe().unwrap();
        let mut args = vec![
            "--gguf".into(),
            local_file.to_string_lossy().into_owned(),
            "net:[0]".into(),
            "test-version".into(),
            "fixture-digest".into(),
            "1073741824".into(),
            "1201".into(),
        ];
        let limits = neural_limits(&args).unwrap();
        assert_eq!(limits.address_space, 1_073_741_824);
        assert_eq!(limits.cpu_seconds, 2);
        assert_eq!(limits.wall, Duration::from_millis(1201));
        assert!(!limits.check_only);
        args[0] = "--gguf-check".into();
        assert!(neural_limits(&args).is_none());
        args.push("test-weights-digest".into());
        assert!(neural_limits(&args).unwrap().check_only);
        args[6] = "300001".into();
        assert!(neural_limits(&args).is_none());
        assert_eq!(fixture_limits().cpu_seconds, 2);
    }

    #[test]
    fn arbitrary_relative_executable_is_refused() {
        assert_eq!(supervise("python3", "worker.py", fixture_limits()), REFUSED);
    }
}
