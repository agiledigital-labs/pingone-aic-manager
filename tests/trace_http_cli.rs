//! `--trace-http` through the built binary. Tracing is switched on for a whole
//! process, so only a process of its own can show an enabled trace.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::process::{Command, Output};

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
        let project = Self::new("https://tenant.example.com");
        let listener = UnixListener::bind(project.0.join(".aic/agent.sock")).unwrap();
        std::thread::spawn(move || {
            while let Ok((stream, _)) = listener.accept() {
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                let request: serde_json::Value = serde_json::from_str(&line).unwrap();
                let reply = match request["op"].as_str().unwrap() {
                    "api_call" => reply.clone(),
                    "status" => serde_json::json!({
                        "type": "status", "unlocked": true, "project_dir": "/tmp",
                        "tenants": ["stub"], "cached_tokens": [],
                        "idle_remaining_secs": 100, "idle_timeout_secs": 3600
                    }),
                    _ => serde_json::json!({"type": "pong", "version": "test", "pid": 1}),
                };
                writeln!(&stream, "{reply}").unwrap();
            }
        });
        project
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_aic"))
            .current_dir(&self.0)
            .env_remove("AIC_PROJECT")
            .arg("--no-prompt")
            .args(args)
            .output()
            .unwrap()
    }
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
            "no response",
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
fn a_request_aic_sends_itself_is_traced_with_its_own_status() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap() > 2 {
            line.clear();
        }
        let head = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        stream.write_all(head.as_bytes()).unwrap();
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
