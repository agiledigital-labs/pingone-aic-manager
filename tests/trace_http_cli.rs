//! `--trace-http` through the built binary. Tracing is switched on for a whole
//! process, so only a process of its own can show an enabled trace.

use std::io::{BufRead, BufReader, ErrorKind, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

struct Project(PathBuf);

impl Project {
    fn new(base_url: &str) -> Self {
        // A socket path has to be short.
        let root = PathBuf::from("/tmp").join(format!("aic-trace-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".aic")).unwrap();
        std::fs::write(
            root.join(".aic/config.toml"),
            format!(
                "project = \"test\"\ndefault_tenant = \"stub\"\n\n[[tenant]]\nname = \"stub\"\n\
                 base_url = \"{base_url}\"\ntheme = \"sandbox\"\nscopes = []\n"
            ),
        )
        .unwrap();
        Self(root)
    }

    /// A project whose daemon answers every API call with `reply`.
    fn with_agent(reply: serde_json::Value) -> Self {
        Self::with_agent_at("https://tenant.example.com", reply)
    }

    fn with_agent_at(base_url: &str, reply: serde_json::Value) -> Self {
        Self::with_agent_answering(base_url, move |_| reply.clone())
    }

    fn with_agent_answering(
        base_url: &str,
        reply: impl Fn(&str) -> serde_json::Value + Send + Sync + 'static,
    ) -> Self {
        let project = Self::new(base_url);
        let reply = Arc::new(reply);
        let listener = UnixListener::bind(project.0.join(".aic/agent.sock")).unwrap();
        std::thread::spawn(move || {
            while let Ok((stream, _)) = listener.accept() {
                let reply = Arc::clone(&reply);
                std::thread::spawn(move || answer(&stream, &*reply));
            }
        });
        project
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_aic"));
        command
            .current_dir(&self.0)
            .env_remove("AIC_PROJECT")
            .env_remove("AIC_TEST_UNSET_BEARER")
            .arg("--no-prompt")
            .args(args);
        command
    }

    fn run(&self, args: &[&str]) -> Output {
        self.command(args).output().unwrap()
    }
}

fn answer(stream: &UnixStream, reply: impl Fn(&str) -> serde_json::Value) {
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).unwrap();
    // Only asking whether anything listens.
    if line.is_empty() {
        return;
    }
    let request: serde_json::Value = serde_json::from_str(&line).unwrap();
    let reply = match request["op"].as_str().unwrap() {
        "api_call" => reply(request["path"].as_str().unwrap()),
        "get_secret" => serde_json::json!({
            "type": "secret",
            "value": {"api_key_id": "key-id", "api_key_secret": "key-secret"}
        }),
        "status" => serde_json::json!({
            "type": "status", "unlocked": true, "project_dir": "/tmp",
            "tenants": ["stub"], "cached_tokens": [],
            "idle_remaining_secs": 100, "idle_timeout_secs": 3600
        }),
        "shutdown" => serde_json::json!({"type": "ok"}),
        _ => serde_json::json!({"type": "pong", "version": "test", "pid": 1}),
    };
    let mut stream = stream;
    writeln!(stream, "{reply}").unwrap();
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The trace on stderr, with each duration replaced by `N`.
fn trace(output: &Output) -> Vec<String> {
    String::from_utf8_lossy(&output.stderr)
        .lines()
        .filter(|line| line.starts_with("http #"))
        .map(|line| match line.rsplit_once(" in ") {
            Some((outcome, _)) => format!("{outcome} in N ms"),
            None => line.to_owned(),
        })
        .collect()
}

const LIST: &str = "GET /openidm/internal/role?_queryFilter=true";

#[test]
fn a_call_through_the_agent_is_traced_beside_unchanged_output() {
    let project = Project::with_agent(serde_json::json!({"type": "json", "value": {"result": []}}));
    let plain = project.run(&["role", "list", "--json"]);
    let traced = project.run(&["role", "list", "--json", "--trace-http"]);
    assert!(traced.status.success(), "{traced:?}");
    assert_eq!(traced.stdout, plain.stdout);
    assert_eq!(trace(&plain), Vec::<String>::new());
    let lines = trace(&traced);
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(
        lines[0].starts_with(&format!("http #1 > {LIST}")),
        "{lines:?}"
    );
    assert!(lines[0].ends_with("via agent, tenant stub"), "{lines:?}");
    assert_eq!(lines[1], "http #1 < 2xx in N ms");
}

#[test]
fn what_the_agent_says_of_a_refusal_ends_the_trace() {
    for (reply, outcome) in [
        (
            serde_json::json!({"type": "api_error", "status": 403, "body": "no"}),
            "403 reported by the agent",
        ),
        (
            serde_json::json!({"type": "locked"}),
            "not sent: the agent is locked",
        ),
        (
            serde_json::json!({"type": "transport", "message": "reset"}),
            "no complete response",
        ),
        (
            serde_json::json!({"type": "error", "message": "bad"}),
            "no status from the agent",
        ),
    ] {
        let output = Project::with_agent(reply).run(&["role", "list", "--trace-http"]);
        assert!(!output.status.success());
        assert_eq!(
            trace(&output).last().unwrap(),
            &format!("http #1 < {outcome} in N ms")
        );
    }
}

#[test]
fn calls_that_overlap_close_under_their_own_numbers() {
    // The queries that overlap are the ones that sort or page. Each is refused
    // with a status that says which it was, the first once a second has arrived.
    let status = |path: &str| 400 + path.len() % 97;
    let arrived = (Mutex::new(0), Condvar::new());
    let project = Project::with_agent_answering("https://tenant.example.com", move |path| {
        if path.contains("_countOnly") || path.contains("/config/") {
            serde_json::json!({"type": "json", "value": {"result": [], "totalPagedResults": 0}})
        } else {
            let mut count = arrived.0.lock().unwrap();
            *count += 1;
            arrived.1.notify_all();
            // A limit, so that calls made one by one fail the assertion below.
            let limit = Duration::from_secs(10);
            drop(
                arrived
                    .1
                    .wait_timeout_while(count, limit, |count| *count < 2),
            );
            serde_json::json!({"type": "api_error", "status": status(path), "body": ""})
        }
    });
    let lines = trace(&project.run(&["sync", "queue", "--json", "--trace-http"]));
    let most_open = lines
        .iter()
        .scan(0_i32, |open, line| {
            *open += if line.contains(" > ") { 1 } else { -1 };
            Some(*open)
        })
        .max();
    assert!(most_open >= Some(2), "nothing overlapped: {lines:?}");
    let mut refused = std::collections::HashSet::new();
    for (number, request) in lines.iter().filter_map(|line| line.split_once(" > ")) {
        let ends: Vec<_> = lines
            .iter()
            .filter_map(|line| line.strip_prefix(&format!("{number} < ")))
            .collect();
        let path = request.split(' ').nth(1).unwrap();
        let expected = if ends[0].starts_with("2xx") {
            assert!(!path.contains("_sortKeys"), "{lines:?}");
            "2xx in N ms".to_owned()
        } else {
            refused.insert(status(path));
            format!("{} reported by the agent in N ms", status(path))
        };
        assert_eq!(ends, [expected], "{lines:?}");
    }
    assert!(refused.len() >= 2, "nothing to tell apart: {lines:?}");
}

#[test]
fn a_host_in_an_entity_id_that_is_no_url_is_hidden() {
    let id = "urn:example:tenant.example.com:idp";
    let project = Project::with_agent(serde_json::json!({"type": "json", "value": {}}));
    let agent = project.run(&["saml", "show", id, "--location", "hosted", "--trace-http"]);
    // An address that refuses at once, and that only the request names.
    let direct = Project::new("https://tenant.example.com")
        .command(&["--bearer-env", "TRACE_TEST_BEARER"])
        .args(["--host", "https://127.0.0.1:1", "saml", "show"])
        .args(["urn:example:127.0.0.1:idp", "--location", "hosted"])
        .arg("--trace-http")
        .env("TRACE_TEST_BEARER", "bearer-value")
        .output()
        .unwrap();
    for (output, hidden) in [
        (agent, vec!["tenant.example.com", "dXJuOmV4YW1wbGU6"]),
        (direct, vec!["127.0.0.1", "dXJuOmV4YW1wbGU6"]),
    ] {
        let lines = trace(&output);
        assert!(lines[0].contains("[redacted]"), "{lines:?}");
        for text in hidden {
            assert!(!lines[0].contains(text), "{lines:?}");
        }
    }
}

/// Reads one request's head from the next connection. A command that ends
/// without connecting fails the test, where a plain `accept` would wait on.
fn accept(listener: &TcpListener) -> TcpStream {
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    let stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                assert!(Instant::now() < deadline, "nothing connected");
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(error) => panic!("{error}"),
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    while reader.read_line(&mut line).unwrap() > 2 {
        line.clear();
    }
    stream
}

#[test]
fn every_retry_of_a_log_request_is_traced() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for (status, body) in [
            ("429 Too Many Requests", ""),
            ("200 OK", r#"{"result":["am-access"]}"#),
        ] {
            let reply = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            accept(&listener).write_all(reply.as_bytes()).unwrap();
        }
    });
    let url = format!("http://127.0.0.1:{port}");
    let output = Project::with_agent_at(&url, serde_json::Value::Null).run(&[
        "logs",
        "sources",
        "--trace-http",
    ]);
    assert!(output.status.success(), "{output:?}");
    let lines = trace(&output);
    assert_eq!(lines.len(), 4, "{lines:?}");
    for (line, number) in [(0, 1), (2, 2)] {
        assert!(
            lines[line].starts_with(&format!("http #{number} > GET /monitoring/logs/sources? [")),
            "{lines:?}"
        );
        assert!(!lines[line].contains("key-secret"), "{lines:?}");
    }
    assert_eq!(lines[1], "http #1 < 429 in N ms");
    assert_eq!(lines[3], "http #2 < 200 in N ms");
}

/// A child that a failing test does not leave behind.
struct Running(Option<Child>);

impl Running {
    fn get(&mut self) -> &mut Child {
        self.0.as_mut().unwrap()
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(child) = &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[test]
fn a_config_that_cannot_be_read_does_not_stop_a_session_command() {
    let run = |args: &[&str]| {
        let project = Project::with_agent(serde_json::Value::Null);
        std::fs::write(project.0.join(".aic/config.toml"), "not toml").unwrap();
        project.run(args)
    };
    for command in ["status", "stop"] {
        let plain = run(&["session", command]);
        assert!(plain.status.success(), "{plain:?}");
        let traced = run(&["session", command, "--trace-http"]);
        assert!(traced.status.success(), "{traced:?}");
        assert_eq!(traced.stdout, plain.stdout);
    }
    // Nor does it change what a command that fails says is wrong.
    let args = ["--bearer-env", "AIC_TEST_UNSET_BEARER", "role", "list"];
    let plain = run(&args);
    assert!(!plain.status.success(), "{plain:?}");
    let traced = run(&[&args[..], &["--trace-http"]].concat());
    assert_eq!(traced.status, plain.status, "{traced:?}");
    assert_eq!(traced.stderr, plain.stderr);
}

#[test]
fn a_request_abandoned_by_ctrl_c_is_closed() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let url = format!("http://127.0.0.1:{port}");
    let project = Project::with_agent_at(&url, serde_json::Value::Null);
    let child = project
        .command(&["logs", "tail", "--trace-http"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut child = Running(Some(child));
    // Held open and never answered.
    let _request = accept(&listener);
    let interrupted = Command::new("kill")
        .args(["-INT", &child.get().id().to_string()])
        .status()
        .unwrap();
    assert!(interrupted.success());
    let deadline = Instant::now() + Duration::from_secs(30);
    while child.get().try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "still running 30 s after Ctrl-C");
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = child.0.take().unwrap().wait_with_output().unwrap();
    assert!(output.status.success(), "{output:?}");
    let lines = trace(&output);
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert_eq!(lines[1], "http #1 < given up waiting in N ms");
}

/// `AicClient` builds its request first, and hands that to the trace.
#[test]
fn a_request_with_a_bearer_from_the_environment_is_traced() {
    // A port nothing listens on: the listener is dropped at once.
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let output = Project::new("https://tenant.example.com")
        .command(&["--bearer-env", "TRACE_TEST_BEARER", "--host"])
        .arg(format!("https://127.0.0.1:{port}"))
        .args(["role", "list", "--trace-http"])
        .env("TRACE_TEST_BEARER", "bearer-value")
        .output()
        .unwrap();
    let lines = trace(&output);
    assert!(
        lines
            .first()
            .is_some_and(|line| line.starts_with(&format!("http #1 > {LIST}"))),
        "{output:?}"
    );
    assert!(!lines[0].contains("bearer-value"), "{lines:?}");
    assert_eq!(lines[1], "http #1 < no final response in N ms");
}

#[test]
fn a_request_aic_sends_itself_is_traced_with_its_own_status() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let head = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        accept(&listener).write_all(head.as_bytes()).unwrap();
    });
    let project = Project::new(&format!("http://127.0.0.1:{port}"));
    let output = project.run(&[
        "saml",
        "metadata",
        "export",
        "https://sp-a.example.com",
        "--realm",
        "bravo",
        "--trace-http",
    ]);
    let lines = trace(&output);
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(
        lines[0].starts_with("http #1 > GET /am/saml2/jsp/exportmetadata.jsp?"),
        "{lines:?}"
    );
    assert_eq!(lines[1], "http #1 < 404 in N ms");
    for hidden in ["127.0.0.1", "example.com"] {
        assert!(!lines[0].contains(hidden), "{lines:?}");
    }
}
