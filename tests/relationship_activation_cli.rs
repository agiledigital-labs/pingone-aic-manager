//! Run managed schema commands against an in-process agent fixture.
//! The socket belongs to a temporary project and never connects to a tenant.

use pingone_aic_manager::undo::{ConflictCheck, DiskLog, EntryStatus, UndoExecutor, UndoLog};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::Duration;

const MANAGED: &str = "/openidm/config/managed";
const REPO: &str = "/openidm/config/repo.ds";
const REPO_PUT: &str = "/openidm/config/repo.ds?waitForCompletion=true";
const SYNC: &str = "/openidm/config/sync";

struct Project(PathBuf);

impl Project {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("aic-rel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".aic")).unwrap();
        std::fs::write(
            root.join(".aic/config.toml"),
            "project = \"test\"\ndefault_tenant = \"stub\"\n\n[[tenant]]\nname = \"stub\"\nbase_url = \"https://tenant.example.com\"\ntheme = \"production\"\nscopes = []\n",
        )
        .unwrap();
        std::fs::write(
            root.join(".aic/settings.toml"),
            "[operator]\nname = \"tester\"\n",
        )
        .unwrap();
        Self(root)
    }

    fn command(&self, no_prompt: bool) -> Command {
        let mut command = self.managed_command(no_prompt);
        command.arg("relationship");
        command
    }

    fn managed_command(&self, no_prompt: bool) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_aic"));
        command
            .current_dir(&self.0)
            .env_remove("AIC_PROJECT")
            .env("XDG_DATA_HOME", self.0.join("data"))
            .env("XDG_STATE_HOME", self.0.join("state"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if no_prompt {
            command.arg("--no-prompt");
        }
        command.arg("managed");
        command
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn managed(mapped_pair_declared: bool) -> Value {
    let mut doc = json!({"_id":"managed","objects":[
        {"name":"widget","onCreate":{"type":"text/javascript","source":"original"},
         "schema":{"type":"object","properties":{}}},
        {"name":"holder","schema":{"type":"object","properties":{}}}
    ]});
    if mapped_pair_declared {
        doc["objects"][0]["schema"]["properties"]["owner"] = json!({
            "type":"relationship", "resourceCollection":[{"path":"managed/holder"}],
            "reverseRelationship":true, "reversePropertyName":"widgets"
        });
        doc["objects"][1]["schema"]["properties"]["widgets"] = json!({
            "type":"array", "items":{"type":"relationship","resourceCollection":[{"path":"managed/widget"}],
            "reverseRelationship":true, "reversePropertyName":"owner"}
        });
    }
    doc
}

fn json_reply(value: Value) -> Value {
    json!({"type":"json","value":value})
}

fn raw_json_reply(document: &str) -> Value {
    json!({"fixture_raw": format!("{{\"type\":\"json\",\"value\":{document}}}\n")})
}

struct Tenant {
    managed: Value,
    repo: Value,
    sync: Value,
    calls: Vec<(String, String)>,
}

impl Tenant {
    fn new(pair: bool) -> Self {
        Self {
            managed: managed(pair),
            repo: json!({"resourceMapping":{"genericMapping":{"managed/*":{"properties":{}}}}}),
            sync: json!({"mappings":[]}),
            calls: Vec::new(),
        }
    }

    fn api(&mut self, request: &Value) -> Value {
        let method = request["method"].as_str().unwrap();
        let path = request["path"].as_str().unwrap();
        self.calls.push((method.into(), path.into()));
        match (method, path) {
            ("GET", MANAGED) => json_reply(self.managed.clone()),
            ("GET", REPO) => json_reply(self.repo.clone()),
            ("GET", SYNC) => json_reply(self.sync.clone()),
            ("PUT", MANAGED) => {
                self.managed = request["body"].clone();
                json_reply(self.managed.clone())
            }
            ("PUT", REPO_PUT) => {
                self.repo = request["body"].clone();
                json_reply(self.repo.clone())
            }
            ("GET", _) if path.contains("?_queryFilter=") => json_reply(json!({"result":[]})),
            _ => json!({"type":"api_error","status":404,"body":"fixture: no record"}),
        }
    }

    fn writes(&self) -> Vec<(&str, &str)> {
        self.calls
            .iter()
            .filter(|(method, _)| method != "GET")
            .map(|(method, path)| (method.as_str(), path.as_str()))
            .collect()
    }

    fn with_empty_widget_entry(mut self) -> Self {
        self.repo["resourceMapping"]["genericMapping"]["managed/widget"] = json!({
            "dnTemplate": "ou=widget,ou=managed,dc=openidm,dc=example,dc=com",
            "objectClasses": ["uidObject", "fr-idm-generic-obj"],
            "jsonAttribute": "fr-idm-json",
            "jsonQueryEqualityMatchingRule": "caseIgnoreJsonQueryMatch",
            "properties": {}
        });
        self
    }
}

fn run(
    project: &Project,
    args: &[&str],
    tenant: Tenant,
    respond: impl FnMut(&mut Tenant, &Value, u32) -> Option<Value>,
) -> (Output, Tenant) {
    let mut command = project.command(true);
    command.args(args);
    run_command(project, command, tenant, respond)
}

fn run_object(project: &Project, args: &[&str], tenant: Tenant) -> (Output, Tenant) {
    let mut command = project.managed_command(true);
    command.arg("object").args(args);
    run_command(project, command, tenant, |_, _, _| None)
}

fn run_command(
    project: &Project,
    mut command: Command,
    mut tenant: Tenant,
    mut respond: impl FnMut(&mut Tenant, &Value, u32) -> Option<Value>,
) -> (Output, Tenant) {
    let listener = UnixListener::bind(project.0.join(".aic/agent.sock")).unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut child = command.spawn().unwrap();
    drop(command); // Close the parent's copies of any terminal slave handles.
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    let mut unanswered = Vec::new();
    loop {
        if child.try_wait().unwrap().is_some() {
            break;
        }
        if std::time::Instant::now() >= deadline {
            child.kill().unwrap();
            panic!(
                "CLI exceeded test deadline: {:?}",
                child.wait_with_output().unwrap()
            );
        }
        let (mut stream, _) = match listener.accept() {
            Ok(connection) => connection,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(1));
                continue;
            }
            Err(error) => panic!("{error}"),
        };
        stream
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let mut line = String::new();
        BufReader::new(&stream).read_line(&mut line).unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        let response = match request["op"].as_str().unwrap() {
            "ping" => json!({"type":"pong","version":"test","pid":1}),
            "status" => json!({"type":"status","unlocked":true,"project_dir":"/tmp/aic-test",
                "tenants":["stub"],"cached_tokens":[],"idle_remaining_secs":100,"idle_timeout_secs":3600}),
            "api_call" => {
                respond(&mut tenant, &request, child.id()).unwrap_or_else(|| tenant.api(&request))
            }
            other => panic!("unexpected agent operation: {other}"),
        };
        if response["fixture_hold"] == true {
            unanswered.push(stream);
        } else if let Some(wire) = response["fixture_raw"].as_str() {
            let _ = stream.write_all(wire.as_bytes());
        } else {
            let _ = writeln!(stream, "{response}");
        }
    }
    (child.wait_with_output().unwrap(), tenant)
}

// Each worker has its own project root and drives the TUI's production
// history executor. The parent supplies the same socket fixture as the CLI.
#[tokio::test]
async fn managed_history_worker() {
    use pingone_aic_manager::app::{App, event::AppEvent};
    use pingone_aic_manager::managed::{ops, screen::Event};

    let Some(root) = worker_root("AIC_TEST_MANAGED_HISTORY") else {
        return;
    };
    assert!(root.join(".aic/agent.sock").exists());
    pingone_aic_manager::config::set_project_root(root).unwrap();
    let mut app = App::new().unwrap();
    let Some(entry) = app.undo.latest_pending("stub", UndoExecutor::Managed) else {
        println!("HISTORY_EMPTY");
        return;
    };
    ops::execute_undo(&mut app, entry.id, true);
    let event = tokio::time::timeout(Duration::from_secs(5), app.events.rx.recv())
        .await
        .unwrap()
        .unwrap();
    match &event {
        AppEvent::Managed(Event::UndoResult { result: Ok(_), .. }) => println!("HISTORY_APPLIED"),
        AppEvent::Managed(Event::UndoResult {
            result: Err(ops::UndoFailure::Conflict(error)),
            ..
        }) => {
            println!("HISTORY_CONFLICT {error}");
        }
        other => panic!("unexpected history result: {other:?}"),
    }
    app.handle_event(event).await.unwrap();
}

fn worker_root(env_key: &str) -> Option<PathBuf> {
    let root = std::env::var_os(env_key).map(PathBuf::from)?;
    assert_eq!(root, std::env::current_dir().unwrap());
    assert!(
        root.file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("aic-rel-")
    );
    Some(root)
}

fn run_history(project: &Project, tenant: Tenant) -> (Output, Tenant) {
    run_history_with(project, tenant, |_, _, _| None)
}

fn run_history_with(
    project: &Project,
    mut tenant: Tenant,
    respond: impl FnMut(&mut Tenant, &Value, u32) -> Option<Value>,
) -> (Output, Tenant) {
    std::fs::remove_file(project.0.join(".aic/agent.sock")).unwrap();
    tenant.calls.clear();
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "managed_history_worker", "--nocapture"])
        .current_dir(&project.0)
        .env("AIC_TEST_MANAGED_HISTORY", &project.0)
        .env_remove("AIC_PROJECT")
        .env("XDG_DATA_HOME", project.0.join("data"))
        .env("XDG_STATE_HOME", project.0.join("state"))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    run_command(project, command, tenant, respond)
}

#[test]
fn field_add_history_checks_the_target_objects_numeric_readback() {
    for ambiguous in [true, false] {
        let project = Project::new();
        let mut fixture = Tenant::new(false);
        let initial = if ambiguous { json!(1) } else { json!(1.0) };
        fixture.managed["objects"][0]["schema"]["properties"]["n"] =
            json!({"type": "number", "default": initial});
        let mut command = project.managed_command(true);
        command.args(["field", "add", "widget.code", "--type", "string", "--yes"]);
        let mut edited_wire = None;
        let (output, tenant) = run_command(&project, command, fixture, |tenant, request, _| {
            match (request["method"].as_str(), request["path"].as_str()) {
                (Some("PUT"), Some(MANAGED)) => {
                    let reply = tenant.api(request);
                    // Apply the field addition, then serve a change alongside it.
                    let obj = &mut tenant.managed["objects"][0];
                    if ambiguous {
                        obj["schema"]["properties"]["n"]["default"] = json!(1.0);
                        let wire = tenant
                            .managed
                            .to_string()
                            .replace("\"default\":1.0", "\"default\":1.0000000000000001");
                        assert!(wire.contains("1.0000000000000001"));
                        edited_wire = Some(wire);
                    } else {
                        obj["schema"]["properties"]["n"]["default"] = json!(1);
                        tenant.managed["objects"][1]["description"] = json!("unrelated edit");
                    }
                    Some(reply)
                }
                (Some("GET"), Some(MANAGED)) if edited_wire.is_some() => {
                    tenant.calls.push(("GET".into(), MANAGED.into()));
                    Some(raw_json_reply(edited_wire.as_deref().unwrap()))
                }
                _ => None,
            }
        });
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{stderr}");
        assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
        let log = DiskLog::load(project.0.join(".aic/undo.log")).unwrap();
        let saved = log.load(log.list(1)[0].id).unwrap();
        if ambiguous {
            assert!(stderr.contains("undo is unavailable"), "{stderr}");
            assert_eq!(saved.status, EntryStatus::Expired);
            assert!(matches!(saved.conflict_check, ConflictCheck::None));
        } else {
            assert_eq!(saved.status, EntryStatus::Pending);
            assert!(matches!(
                saved.conflict_check,
                ConflictCheck::ContentEqualsAfter { body } if body == tenant.managed["objects"][0]
            ));
        }
        let (history, tenant) = run_history_with(&project, tenant, |tenant, request, _| {
            if let Some(wire) = &edited_wire
                && request["method"] == "GET"
                && request["path"] == MANAGED
                && tenant.writes().is_empty()
            {
                tenant.calls.push(("GET".into(), MANAGED.into()));
                return Some(raw_json_reply(wire));
            }
            None
        });
        assert!(history.status.success(), "{history:?}");
        let stdout = String::from_utf8_lossy(&history.stdout);
        let properties = &tenant.managed["objects"][0]["schema"]["properties"];
        if ambiguous {
            assert!(stdout.contains("HISTORY_EMPTY"), "{stdout}");
            assert!(tenant.writes().is_empty());
            assert_eq!(properties["code"]["type"], "string");
        } else {
            assert!(stdout.contains("HISTORY_APPLIED"), "{stdout}");
            assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
            assert!(properties.get("code").is_none());
            assert_eq!(
                tenant.managed["objects"][1]["description"],
                "unrelated edit"
            );
        }
    }
}

#[test]
fn refused_bare_delete_and_rename_leave_nothing_for_history_to_apply() {
    for rename in [false, true] {
        let project = Project::new();
        let mut command = project.managed_command(true);
        command.arg("object");
        if rename {
            command.args(["rename", "widget", "renamed", "--yes"]);
        } else {
            command.args(["delete", "widget", "--yes"]);
        }
        let mut schema_reads = 0;
        let (output, tenant) = run_command(
            &project,
            command,
            Tenant::new(false),
            |tenant, request, _| {
                if request["method"] == "GET" && request["path"] == MANAGED {
                    schema_reads += 1;
                    if schema_reads == 2 {
                        if rename {
                            tenant.managed["objects"][0]["name"] = json!("renamed");
                        } else {
                            tenant.managed["objects"].as_array_mut().unwrap().remove(0);
                        }
                    }
                }
                None
            },
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(1), "{stderr}");
        assert!(
            stderr.contains("config/managed changed since the write was planned"),
            "{stderr}"
        );
        assert_eq!(schema_reads, 2);
        assert!(tenant.writes().is_empty());
        assert!(!project.0.join(".aic/undo.log").exists());
        let (history, tenant) = run_history(&project, tenant);
        assert!(history.status.success(), "{history:?}");
        assert!(String::from_utf8_lossy(&history.stdout).contains("HISTORY_EMPTY"));
        assert!(tenant.writes().is_empty());
    }
}

#[test]
fn history_uses_the_confirmed_normalized_schema_and_refuses_later_edits() {
    for (args, mapping, edit_during, edit_after) in [
        (&["delete", "widget", "--yes"][..], false, false, false),
        (
            &["rename", "widget", "renamed", "--yes"][..],
            false,
            false,
            false,
        ),
        (
            &["delete", "widget", "--remove-mapping", "--force", "--yes"][..],
            true,
            false,
            false,
        ),
        (
            &["delete", "widget", "--remove-mapping", "--force", "--yes"][..],
            true,
            true,
            false,
        ),
        (
            &["delete", "widget", "--remove-mapping", "--force", "--yes"][..],
            true,
            false,
            true,
        ),
    ] {
        let project = Project::new();
        let undo_path = project.0.join(".aic/undo.log");
        let mut command = project.managed_command(true);
        command.arg("object").args(args);
        let mut fixture = Tenant::new(false);
        if mapping {
            fixture = fixture.with_empty_widget_entry();
        }
        fixture.managed["objects"][1]["schema"]["properties"]["n"] =
            json!({"type": "number", "enum": [1.0, 2.0]});
        let (output, mut tenant) = run_command(&project, command, fixture, |tenant, request, _| {
            if request["method"] != "PUT" || request["path"] != MANAGED {
                return None;
            }
            let log = DiskLog::load(undo_path.clone()).unwrap();
            let staged = log.load(log.list(1)[0].id).unwrap();
            assert_eq!(staged.status, EntryStatus::Expired);
            assert!(matches!(staged.conflict_check, ConflictCheck::None));
            assert!(log.latest_pending("stub", UndoExecutor::Managed).is_none());
            tenant.api(request);
            let holder = tenant.managed["objects"]
                .as_array_mut()
                .unwrap()
                .last_mut()
                .unwrap();
            holder["schema"]["properties"]["n"]["enum"] = json!([1, 2]);
            if edit_during {
                holder["description"] = json!("unrelated edit");
            }
            Some(json_reply(tenant.managed.clone()))
        });
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{args:?}: {stderr}");
        let mut writes = vec![("PUT", MANAGED)];
        if mapping {
            writes.push(("PUT", REPO_PUT));
        }
        assert_eq!(tenant.writes(), writes);
        let log = DiskLog::load(undo_path.clone()).unwrap();
        let saved = log.load(log.list(1)[0].id).unwrap();
        if edit_during {
            assert_eq!(saved.status, EntryStatus::Expired);
            assert!(matches!(saved.conflict_check, ConflictCheck::None));
        } else {
            assert_eq!(saved.status, EntryStatus::Pending);
            assert!(matches!(
                saved.conflict_check,
                ConflictCheck::ContentEqualsAfter { body } if body == tenant.managed
            ));
        }
        if edit_after {
            tenant.managed["objects"]
                .as_array_mut()
                .unwrap()
                .last_mut()
                .unwrap()["description"] = json!("unrelated edit");
        }
        let (history, tenant) = run_history(&project, tenant);
        assert!(history.status.success(), "{history:?}");
        let stdout = String::from_utf8_lossy(&history.stdout);
        if edit_during || edit_after {
            let expected = if edit_during {
                "HISTORY_EMPTY"
            } else {
                "HISTORY_CONFLICT"
            };
            assert!(stdout.contains(expected), "{stdout}");
            assert!(tenant.writes().is_empty());
            assert_eq!(
                tenant.managed["objects"][0]["description"],
                "unrelated edit"
            );
        } else {
            assert!(stdout.contains("HISTORY_APPLIED"), "{stdout}");
            assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
            assert_eq!(tenant.managed["objects"][0]["name"], "widget");
        }
    }
}

/// Runs `check` on every case at the same time. For cases that each wait out the
/// CLI's own retry delays, which are seconds long and take no CPU.
fn each_at_once<T: Send>(cases: impl IntoIterator<Item = T>, check: impl Fn(T) + Sync) {
    let check = &check;
    std::thread::scope(|scope| {
        for case in cases {
            scope.spawn(move || check(case));
        }
    });
}

fn set_args() -> [&'static str; 13] {
    [
        "set",
        "widget.owner",
        "--target",
        "holder",
        "--forward",
        "one",
        "--reverse",
        "many",
        "--reverse-key",
        "widgets",
        "--wait-activation=3",
        "--yes",
        "--json",
    ]
}

fn map_args(capture: &Path) -> [&str; 7] {
    [
        "map",
        "widget.owner",
        "--capture",
        capture.to_str().unwrap(),
        "--wait-activation=3",
        "--yes",
        "--json",
    ]
}

#[test]
fn object_delete_removes_the_generated_empty_properties_entry() {
    let project = Project::new();
    let fixture = Tenant::new(false).with_empty_widget_entry();
    let original_repo = fixture.repo.clone();
    let (output, tenant) = run_object(
        &project,
        &[
            "delete",
            "widget",
            "--remove-mapping",
            "--force",
            "--yes",
            "--json",
        ],
        fixture,
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stderr}");
    assert_eq!(
        tenant.calls,
        [
            ("GET".into(), MANAGED.into()),
            ("GET".into(), REPO.into()),
            ("GET".into(), MANAGED.into()),
            ("GET".into(), REPO.into()),
            ("GET".into(), MANAGED.into()),
            ("PUT".into(), MANAGED.into()),
            ("GET".into(), MANAGED.into()),
            ("GET".into(), MANAGED.into()),
            ("GET".into(), REPO.into()),
            ("GET".into(), MANAGED.into()),
            ("PUT".into(), REPO_PUT.into()),
            ("GET".into(), REPO.into()),
        ]
    );
    assert_eq!(tenant.repo, Tenant::new(false).repo);
    assert_eq!(
        tenant.managed["objects"],
        json!([managed(false)["objects"][1]])
    );
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["mappings_removed"], json!(["managed/widget"]));
    assert!(stderr.contains("confirmed by re-read"), "{stderr}");
    let backups: Vec<_> = std::fs::read_dir(project.0.join(".aic/backups"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(backups.len(), 1);
    let backup: Value = serde_json::from_slice(&std::fs::read(&backups[0]).unwrap()).unwrap();
    assert_eq!(backup, original_repo);
}

fn assert_object_delete_plan_refused(fixture: Tenant, reason: &str) {
    let project = Project::new();
    let managed = fixture.managed.clone();
    let repo = fixture.repo.clone();
    let (output, tenant) = run_object(
        &project,
        &["delete", "widget", "--remove-mapping", "--force", "--yes"],
        fixture,
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success(), "{stderr}");
    assert!(
        stderr.contains("nothing was written") && stderr.contains(reason),
        "{stderr}"
    );
    assert_eq!(tenant.managed, managed);
    assert_eq!(tenant.repo, repo);
    assert!(tenant.writes().is_empty());
    assert!(!project.0.join(".aic/undo.log").exists());
    assert!(!project.0.join(".aic/backups").exists());
}

#[test]
fn object_delete_refuses_a_generated_empty_entry_with_one_extra_field() {
    let mut fixture = Tenant::new(false).with_empty_widget_entry();
    fixture.repo["resourceMapping"]["genericMapping"]["managed/widget"]["unusual"] = json!(1);
    assert_object_delete_plan_refused(fixture, "differs in unusual");
}

#[test]
fn object_delete_refuses_an_entry_still_mapping_a_property() {
    let mut fixture = Tenant::new(true).with_empty_widget_entry();
    fixture.repo["resourceMapping"]["genericMapping"]["managed/widget"]["properties"]["owner"] =
        json!({"type":"reference","resourcePath":"managed/holder"});
    assert_object_delete_plan_refused(fixture, "still maps owner");
}

#[test]
fn object_delete_refuses_an_entry_named_by_another_mapping() {
    let mut fixture = Tenant::new(false).with_empty_widget_entry();
    fixture.repo["resourceMapping"]["explicitMapping"] = json!({
        "internal/notification": {"properties": {"target": {
            "type": "reverseReference", "resourcePath": "managed/widget"
        }}}
    });
    assert_object_delete_plan_refused(fixture, "internal/notification.target (explicitMapping)");
}

#[test]
fn object_delete_refuses_an_entry_outside_generic_mapping_or_in_multiple_sections() {
    for generic in [false, true] {
        let mut fixture = Tenant::new(false).with_empty_widget_entry();
        let entry = fixture.repo["resourceMapping"]["genericMapping"]["managed/widget"].clone();
        if !generic {
            fixture.repo["resourceMapping"]["genericMapping"]
                .as_object_mut()
                .unwrap()
                .remove("managed/widget");
        }
        fixture.repo["resourceMapping"]["explicitMapping"] = json!({"managed/widget": entry});
        assert_object_delete_plan_refused(
            fixture,
            "removal requires a single genericMapping entry",
        );
    }
}

#[test]
fn object_delete_with_no_per_type_entry_makes_remove_mapping_a_no_op() {
    let (output, tenant) = run_object(
        &Project::new(),
        &["delete", "widget", "--remove-mapping", "--yes", "--json"],
        Tenant::new(false),
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stderr}");
    assert!(
        stderr.contains("no per-type entry for managed/widget"),
        "{stderr}"
    );
    assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body, json!({"deleted": "widget", "changed": []}));
}

#[test]
fn object_delete_without_a_plan_reports_an_entry_added_during_the_final_schema_read() {
    let project = Project::new();
    let mut command = project.managed_command(true);
    command.args([
        "object",
        "delete",
        "widget",
        "--remove-mapping",
        "--force",
        "--yes",
        "--json",
    ]);
    let entry = Tenant::new(false).with_empty_widget_entry().repo
        ["resourceMapping"]["genericMapping"]["managed/widget"].clone();
    let mut repo_reads = 0;
    let mut entry_added = false;
    let (output, tenant) = run_command(
        &project,
        command,
        Tenant::new(false),
        |tenant, request, _| {
            if request["method"] == "GET" && request["path"] == REPO {
                repo_reads += 1;
            } else if request["method"] == "GET"
                && request["path"] == MANAGED
                && repo_reads == 2
                && tenant.writes().is_empty()
            {
                tenant.repo["resourceMapping"]["genericMapping"]["managed/widget"] = entry.clone();
                entry_added = true;
            }
            None
        },
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(entry_added && output.status.success(), "{stderr}");
    assert_eq!(repo_reads, 3);
    assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    assert_eq!(
        tenant.repo["resourceMapping"]["genericMapping"]["managed/widget"],
        entry
    );
    assert!(
        stderr.contains("aic managed relationship repair widget --empty-entry --tenant=stub"),
        "{stderr}"
    );
    assert!(!stderr.contains("has no per-type entry"), "{stderr}");
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["deleted"], "widget");
    assert_eq!(body["mappings_leftover"], json!(["managed/widget"]));
    assert!(body.get("mappings_removed").is_none());
    assert!(!project.0.join(".aic/backups").exists());
}

#[test]
fn bare_object_delete_reports_the_leftover_and_repair_command() {
    let fixture = Tenant::new(false).with_empty_widget_entry();
    let expected_repo = fixture.repo.clone();
    let (output, tenant) = run_object(
        &Project::new(),
        &["delete", "widget", "--yes", "--json"],
        fixture,
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stderr}");
    assert!(
        stderr.contains("aic managed relationship repair widget --empty-entry --tenant=stub"),
        "{stderr}"
    );
    assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    assert_eq!(tenant.repo, expected_repo);
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["mappings_leftover"], json!(["managed/widget"]));
}

#[test]
fn object_delete_without_a_plan_reports_a_failed_information_read() {
    for remove_mapping in [false, true] {
        let project = Project::new();
        let mut command = project.managed_command(true);
        command.args(["object", "delete", "widget", "--yes", "--json"]);
        if remove_mapping {
            command.arg("--remove-mapping");
        }
        let (output, tenant) = run_command(
            &project,
            command,
            Tenant::new(false),
            |tenant, request, _| {
                (request["method"] == "GET" && request["path"] == REPO
                    && tenant.writes().contains(&("PUT", MANAGED))).then(|| {
                    json!({"type":"api_error","status":403,"body":"fixture: repo.ds read denied"})
                })
            },
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{stderr}");
        assert!(!stderr.contains("has no per-type entry"), "{stderr}");
        let body: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(
            body["mapping_check_error"]
                .as_str()
                .unwrap()
                .contains("403")
        );
        assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    }
}

#[test]
fn object_delete_rechecks_repo_ds_before_either_put() {
    for (fixture, reason) in [
        (
            Tenant::new(false).with_empty_widget_entry(),
            "differs in unusual",
        ),
        (Tenant::new(false), "appeared after planning"),
    ] {
        let project = Project::new();
        let mut command = project.managed_command(true);
        command.args([
            "object",
            "delete",
            "widget",
            "--remove-mapping",
            "--force",
            "--yes",
            "--json",
        ]);
        let had_entry = fixture.repo["resourceMapping"]["genericMapping"]
            .get("managed/widget")
            .is_some();
        let original_managed = fixture.managed.clone();
        let mut edit_injected = false;
        let (output, tenant) = run_command(&project, command, fixture, |tenant, request, _| {
            if request["path"] == MANAGED
                && tenant
                    .calls
                    .iter()
                    .any(|(method, path)| method == "GET" && path == REPO)
                && !edit_injected
            {
                assert_eq!(request["method"], "GET");
                assert!(tenant.writes().is_empty());
                let entry = &mut tenant.repo["resourceMapping"]["genericMapping"]["managed/widget"];
                if had_entry {
                    entry["unusual"] = json!(1);
                } else {
                    // An eligible new entry still needs a plan and consent.
                    *entry = Tenant::new(false).with_empty_widget_entry().repo
                        ["resourceMapping"]["genericMapping"]["managed/widget"].clone();
                }
                edit_injected = true;
            }
            None
        });
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(edit_injected && !output.status.success(), "{stderr}");
        assert!(stderr.contains(reason), "{stderr}");
        assert!(output.stdout.is_empty());
        assert_eq!(
            tenant.calls.iter().filter(|(_, path)| path == REPO).count(),
            2
        );
        assert!(tenant.writes().is_empty());
        assert_eq!(tenant.managed, original_managed);
        assert!(!project.0.join(".aic/undo.log").exists());
        assert!(!project.0.join(".aic/backups").exists());
    }
}

#[test]
fn object_delete_uses_the_fresh_plan_when_an_unrelated_repo_entry_changes() {
    let project = Project::new();
    let mut command = project.managed_command(true);
    command.args([
        "object",
        "delete",
        "widget",
        "--remove-mapping",
        "--force",
        "--yes",
    ]);
    let mut reads = 0;
    let (output, tenant) = run_command(
        &project,
        command,
        Tenant::new(false).with_empty_widget_entry(),
        |tenant, request, _| {
            if request["method"] == "GET" && request["path"] == REPO {
                reads += 1;
                if reads == 2 {
                    assert!(tenant.writes().is_empty());
                    tenant.repo["resourceMapping"]["genericMapping"]["managed/holder"] =
                        json!({"properties": {}});
                }
            }
            None
        },
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(tenant.writes(), [("PUT", MANAGED), ("PUT", REPO_PUT)]);
    let entries = &tenant.repo["resourceMapping"]["genericMapping"];
    assert!(entries.get("managed/widget").is_none());
    assert_eq!(entries["managed/holder"], json!({"properties": {}}));
}

#[test]
fn busy_undo_log_refuses_object_delete_before_the_final_schema_read() {
    let project = Project::new();
    let undo_path = project.0.join(".aic/undo.log");
    let lock =
        std::fs::File::create(pingone_aic_manager::statefile::lock_path(&undo_path)).unwrap();
    lock.lock().unwrap();
    let mut schema_reads = 0;
    let mut command = project.managed_command(true);
    command.args([
        "object",
        "delete",
        "widget",
        "--remove-mapping",
        "--force",
        "--yes",
        "--json",
    ]);
    let (output, tenant) = run_command(
        &project,
        command,
        Tenant::new(false).with_empty_widget_entry(),
        |tenant, request, _| {
            if request["method"] == "GET" && request["path"] == MANAGED {
                schema_reads += 1;
            }
            if request["method"] == "GET" && request["path"] == REPO {
                tenant.managed["objects"][1]["description"] = json!("concurrent edit");
            }
            None
        },
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(schema_reads, 1, "{stderr}");
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("undo log is busy"), "{stderr}");
    assert!(tenant.writes().is_empty(), "{:?}", tenant.writes());
    assert_eq!(
        tenant.managed["objects"][1]["description"],
        "concurrent edit"
    );
    assert!(output.stdout.is_empty());
    assert!(!undo_path.exists());
    assert!(!project.0.join(".aic/backups").exists());
}

#[test]
fn undo_append_refuses_if_the_lock_becomes_busy_during_the_final_read() {
    let project = Project::new();
    let undo_path = project.0.join(".aic/undo.log");
    let mut command = project.managed_command(true);
    command.args(["object", "delete", "widget", "--yes"]);
    let mut schema_reads = 0;
    let mut contender = None;
    let (output, tenant) = run_command(&project, command, Tenant::new(false), |_, request, _| {
        if request["method"] == "GET" && request["path"] == MANAGED {
            schema_reads += 1;
            if schema_reads == 2 {
                let lock = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(pingone_aic_manager::statefile::lock_path(&undo_path))
                    .unwrap();
                lock.try_lock().unwrap();
                contender = Some(lock);
            }
        }
        None
    });
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(contender.is_some(), "the fixture missed the final read");
    assert_eq!(schema_reads, 2, "{stderr}");
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("undo log is busy"), "{stderr}");
    assert!(tenant.writes().is_empty());
    assert!(!undo_path.exists());
}

#[tokio::test]
async fn esv_undo_result_worker() {
    use pingone_aic_manager::app::{App, event::AppEvent};
    use pingone_aic_manager::esv::{screen::Event, state::UndoFailure};

    let Some(root) = worker_root("AIC_TEST_ESV_UNDO_RESULT") else {
        return;
    };
    pingone_aic_manager::config::set_project_root(root.clone()).unwrap();
    let mut app = App::new().unwrap();
    let undo_id = app
        .undo
        .latest_pending("stub", UndoExecutor::Esv)
        .unwrap()
        .id;
    println!("\nESV_READY");
    assert_eq!(std::io::stdin().read_line(&mut String::new()).unwrap(), 1);
    assert!(root.join(".aic/agent.sock").exists());
    let start = std::time::Instant::now();
    app.handle_event(AppEvent::Esv(Event::UndoResult {
        tenant: "stub".into(),
        undo_id,
        result: Err(UndoFailure::Failed("fixture undo failure".into())),
    }))
    .await
    .unwrap();
    assert_eq!(
        app.undo.load(undo_id).unwrap().status,
        EntryStatus::AppliedFailure
    );
    println!("\nESV_DONE {:?}", start.elapsed());
}

#[test]
fn esv_undo_result_completes_while_managed_final_schema_get_is_outstanding() {
    use pingone_aic_manager::undo::{Capability, Sensitivity, UndoEntry, UndoOp};

    let project = Project::new();
    let undo_path = project.0.join(".aic/undo.log");
    let esv_id = DiskLog::load(undo_path.clone())
        .unwrap()
        .record(UndoEntry::pending(
            "stub".into(),
            "esv",
            "Restore fixture ESV",
            Sensitivity::PublicMetadata,
            Capability::Undoable,
            Some(UndoOp::EsvVariableRestore {
                tenant: "stub".into(),
                body: json!({"_id": "esv-a"}),
            }),
            ConflictCheck::ResourceAbsent,
        ))
        .unwrap();
    let mut worker = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "esv_undo_result_worker", "--nocapture"])
        .current_dir(&project.0)
        .env("AIC_TEST_ESV_UNDO_RESULT", &project.0)
        .env_remove("AIC_PROJECT")
        .env("XDG_DATA_HOME", project.0.join("data"))
        .env("XDG_STATE_HOME", project.0.join("state"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut event_trigger = worker.stdin.take().unwrap();
    let stdout = worker.stdout.take().unwrap();
    let (send, events) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let line = line.unwrap();
            if line.starts_with("ESV_") && send.send(line).is_err() {
                break;
            }
        }
    });
    assert_eq!(
        events.recv_timeout(Duration::from_secs(5)).unwrap(),
        "ESV_READY"
    );

    let mut command = project.managed_command(true);
    command.args(["object", "delete", "widget", "--yes"]);
    let mut schema_reads = 0;
    let mut handled_while_get_pending = false;
    let (output, tenant) = run_command(&project, command, Tenant::new(false), |_, request, _| {
        if request["method"] == "GET" && request["path"] == MANAGED {
            schema_reads += 1;
            if schema_reads == 2 {
                // Announce the ESV result while the CLI is waiting for this
                // GET. Always release the response after the deadline.
                writeln!(event_trigger).unwrap();
                if let Ok(done) = events.recv_timeout(Duration::from_millis(700)) {
                    assert!(done.starts_with("ESV_DONE "), "{done}");
                    eprintln!("{done}");
                    handled_while_get_pending = true;
                }
            }
        }
        None
    });
    drop(event_trigger);
    assert!(worker.wait().unwrap().success());
    reader.join().unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(
        handled_while_get_pending,
        "the ESV event waited for the managed GET"
    );
    assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    let log = DiskLog::load(undo_path).unwrap();
    assert_eq!(
        log.load(esv_id).unwrap().status,
        EntryStatus::AppliedFailure
    );
    assert!(log.latest_pending("stub", UndoExecutor::Managed).is_some());
}

#[test]
fn object_delete_refuses_schema_drift_during_the_repo_replan() {
    for fixture in [
        Tenant::new(false).with_empty_widget_entry(),
        Tenant::new(false),
    ] {
        let project = Project::new();
        let mut command = project.managed_command(true);
        command.args([
            "object",
            "delete",
            "widget",
            "--remove-mapping",
            "--force",
            "--yes",
            "--json",
        ]);
        let mut repo_reads = 0;
        let original_repo = fixture.repo.clone();
        let concurrent = json!({"type": "string"});
        let mut expected_managed = fixture.managed.clone();
        expected_managed["objects"][1]["schema"]["properties"]["concurrent"] = concurrent.clone();
        let (output, tenant) = run_command(&project, command, fixture, |tenant, request, _| {
            if request["method"] == "GET" && request["path"] == REPO {
                repo_reads += 1;
                if repo_reads == 2 {
                    assert!(tenant.writes().is_empty());
                    tenant.managed["objects"][1]["schema"]["properties"]["concurrent"] =
                        concurrent.clone();
                }
            }
            None
        });
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(repo_reads, 2);
        assert!(!output.status.success(), "{stderr}");
        assert!(
            stderr.contains("config/managed changed since the write was planned"),
            "{stderr}"
        );
        assert!(tenant.writes().is_empty());
        assert_eq!(tenant.managed, expected_managed);
        assert_eq!(tenant.repo, original_repo);
        assert!(output.stdout.is_empty());
        assert!(!project.0.join(".aic/undo.log").exists());
        assert!(!project.0.join(".aic/backups").exists());
    }
}

#[test]
fn object_delete_refuses_a_raw_numeric_edit_in_the_final_schema_read() {
    let project = Project::new();
    let mut command = project.managed_command(true);
    command.args([
        "object",
        "delete",
        "widget",
        "--remove-mapping",
        "--force",
        "--yes",
        "--json",
    ]);
    let mut fixture = Tenant::new(false).with_empty_widget_entry();
    let original_repo = fixture.repo.clone();
    fixture.managed["objects"][1]["schema"]["properties"]["n"] =
        json!({"type": "number", "default": "WIRE_NUMBER"});
    let template = fixture.managed.to_string();
    let mut stored_wire = template.replace("\"WIRE_NUMBER\"", "9007199254740992");
    let edited_wire = template.replace("\"WIRE_NUMBER\"", "9007199254740993.0");
    let mut repo_reads = 0;
    let mut served_edit = false;
    let (output, tenant) = run_command(&project, command, fixture, |tenant, request, _| {
        match (request["method"].as_str(), request["path"].as_str()) {
            (Some("GET"), Some(REPO)) => {
                repo_reads += 1;
                if repo_reads == 2 {
                    stored_wire.clone_from(&edited_wire);
                }
            }
            (Some("GET"), Some(MANAGED)) => {
                served_edit |= repo_reads == 2;
                tenant.calls.push(("GET".into(), MANAGED.into()));
                return Some(raw_json_reply(&stored_wire));
            }
            (Some("PUT"), Some(MANAGED)) => stored_wire = request["body"].to_string(),
            _ => {}
        }
        None
    });
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(served_edit, "{stderr}");
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains(
            "config/managed changed since the write was planned; refusing to overwrite it"
        ),
        "{stderr}"
    );
    assert!(tenant.writes().is_empty());
    assert_eq!(stored_wire, edited_wire);
    assert_eq!(tenant.repo, original_repo);
    assert!(!project.0.join(".aic/undo.log").exists());
}

#[test]
fn object_delete_reports_the_completed_schema_delete_when_repo_ds_drifts() {
    let project = Project::new();
    let mut command = project.managed_command(true);
    command.args([
        "object",
        "delete",
        "widget",
        "--remove-mapping",
        "--force",
        "--yes",
        "--json",
    ]);
    let (output, tenant) = run_command(
        &project,
        command,
        Tenant::new(false).with_empty_widget_entry(),
        |tenant, request, _| {
            if request["method"] == "PUT" && request["path"] == MANAGED {
                tenant.repo["resourceMapping"]["genericMapping"]["managed/widget"]["unusual"] =
                    json!(1);
            }
            None
        },
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success(), "{stderr}");
    assert!(
        stderr.contains("managed object widget was deleted"),
        "{stderr}"
    );
    assert!(stderr.contains("config/repo.ds changed since"), "{stderr}");
    assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    assert_eq!(
        tenant.repo["resourceMapping"]["genericMapping"]["managed/widget"]["unusual"],
        1
    );
    assert!(!project.0.join(".aic/backups").exists());
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["schema_delete_confirmed"], true);
    let cleanup = &body["mapping_cleanup"];
    assert_eq!(cleanup["status"], "not_written");
    assert!(cleanup.get("backup").is_none());
    assert_no_repo_put_message(&stderr, cleanup);
}

fn assert_no_repo_put_message(stderr: &str, cleanup: &Value) {
    let error = cleanup["error"].as_str().unwrap();
    for message in [stderr, error] {
        assert!(
            message.contains("No config/repo.ds PUT was sent"),
            "{message}"
        );
        assert!(!message.contains("nothing was written"), "{message}");
    }
}

#[test]
fn object_delete_reports_a_backup_failure_as_a_skipped_repo_put() {
    let project = Project::new();
    std::fs::write(project.0.join(".aic/backups"), "fixture").unwrap();
    let original = Tenant::new(false).with_empty_widget_entry();
    let original_repo = original.repo.clone();
    let (output, tenant) = run_object(
        &project,
        &[
            "delete",
            "widget",
            "--remove-mapping",
            "--force",
            "--yes",
            "--json",
        ],
        original,
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains("could not create config/repo.ds backup"),
        "{stderr}"
    );
    assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    assert_eq!(tenant.repo, original_repo);
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["schema_delete_confirmed"], true);
    let cleanup = &body["mapping_cleanup"];
    assert_eq!(cleanup["status"], "not_written");
    assert!(cleanup.get("backup").is_none());
    assert_no_repo_put_message(&stderr, cleanup);
}

#[test]
fn object_delete_refuses_repo_put_if_the_type_is_recreated_during_the_repo_get() {
    let project = Project::new();
    let fixture = Tenant::new(false).with_empty_widget_entry();
    let widget = fixture.managed["objects"][0].clone();
    let original_repo = fixture.repo.clone();
    let mut command = project.managed_command(true);
    command.args([
        "object",
        "delete",
        "widget",
        "--remove-mapping",
        "--force",
        "--yes",
        "--json",
    ]);
    let mut recreated = false;
    let (output, tenant) = run_command(&project, command, fixture, |tenant, request, _| {
        if request["method"] == "GET"
            && request["path"] == REPO
            && tenant.writes() == [("PUT", MANAGED)]
            && !recreated
        {
            tenant.managed["objects"]
                .as_array_mut()
                .unwrap()
                .push(widget.clone());
            recreated = true;
        }
        None
    });
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(recreated, "{stderr}");
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains("could not confirm widget is absent from config/managed"),
        "{stderr}"
    );
    assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    assert_eq!(tenant.managed["objects"][1], widget);
    assert_eq!(tenant.repo, original_repo);
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["schema_delete_confirmed"], true);
    let cleanup = &body["mapping_cleanup"];
    assert_eq!(cleanup["status"], "not_written");
    assert_no_repo_put_message(&stderr, cleanup);
    let backup = std::fs::read(cleanup["backup"].as_str().unwrap()).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&backup).unwrap(),
        original_repo
    );
}

#[test]
fn accepted_delete_confirms_normalized_enums_or_completes_on_a_fresh_run() {
    let args = [
        "delete",
        "widget",
        "--remove-mapping",
        "--force",
        "--yes",
        "--json",
    ];
    for landed in [true, false] {
        let project = Project::new();
        let mut command = project.managed_command(true);
        command.arg("object").args(args);
        let mut fixture = Tenant::new(false).with_empty_widget_entry();
        let original_repo = fixture.repo.clone();
        fixture.managed["objects"][1]["schema"]["properties"]["n"] =
            json!({"type": "number", "enum": [1.0, 2.0]});
        let mut normalized_base = fixture.managed.clone();
        normalized_base["objects"][1]["schema"]["properties"]["n"]["enum"] = json!([1, 2]);
        let mut schema_puts = 0;
        let mut first_readback = true;
        let (mut output, mut tenant) =
            run_command(&project, command, fixture, |tenant, request, _| {
                if request["path"] != MANAGED {
                    return None;
                }
                if request["method"] == "PUT" {
                    schema_puts += 1;
                    if schema_puts == 1 && !landed {
                        tenant.calls.push(("PUT".into(), MANAGED.into()));
                        tenant.managed = normalized_base.clone();
                        return Some(json_reply(tenant.managed.clone()));
                    }
                    tenant.api(request);
                    tenant.managed["objects"][0]["schema"]["properties"]["n"]["enum"] =
                        json!([1, 2]);
                    return Some(json_reply(tenant.managed.clone()));
                }
                if schema_puts == 1 && std::mem::take(&mut first_readback) {
                    tenant.calls.push(("GET".into(), MANAGED.into()));
                    return Some(json_reply(normalized_base.clone()));
                }
                None
            });
        if !landed {
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert_eq!(output.status.code(), Some(1), "{stderr}");
            assert!(
                stderr.contains("accepted but its result was not confirmed"),
                "{stderr}"
            );
            assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
            assert_eq!(tenant.repo, original_repo);
            assert_eq!(tenant.managed, normalized_base);

            // Run the same command against the persisted normalized schema.
            std::fs::remove_file(project.0.join(".aic/agent.sock")).unwrap();
            tenant.calls.clear();
            (output, tenant) = run_object(&project, &args, tenant);
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "first PUT landed={landed}: {stderr}"
        );
        assert_eq!(tenant.writes(), [("PUT", MANAGED), ("PUT", REPO_PUT)]);
        assert_eq!(
            tenant.managed["objects"],
            json!([normalized_base["objects"][1]])
        );
        assert!(tenant.repo["resourceMapping"]["genericMapping"]["managed/widget"].is_null());
    }
}

#[test]
fn accepted_delete_does_not_resend_over_raw_wire_numeric_edits() {
    let cases = [
        ("9007199254740992", "9007199254740993.0"),
        ("1", "1.0000000000000001"),
        ("-9223372036854775808", "-9223372036854775809"),
        ("9007199254740992", "9007199254740993"),
        ("1.0", "1.0000000000000001"),
    ];
    each_at_once(cases, |(base, edit)| {
        let project = Project::new();
        let mut command = project.managed_command(true);
        command.args([
            "object",
            "delete",
            "widget",
            "--remove-mapping",
            "--force",
            "--yes",
            "--json",
        ]);
        let mut fixture = Tenant::new(false).with_empty_widget_entry();
        let original_repo = fixture.repo.clone();
        fixture.managed["objects"][1]["schema"]["properties"]["n"] =
            json!({"type": "number", "default": "WIRE_NUMBER"});
        let template = fixture.managed.to_string();
        let edited_wire = template.replace("\"WIRE_NUMBER\"", edit);
        let mut stored_wire = template.replace("\"WIRE_NUMBER\"", base);
        let mut acknowledged = false;
        let (output, tenant) = run_command(&project, command, fixture, |tenant, request, _| {
            if request["path"] != MANAGED {
                return None;
            }
            if request["method"] == "PUT" {
                if !acknowledged {
                    acknowledged = true;
                    // Drop the first PUT and persist the independent edit.
                    tenant.calls.push(("PUT".into(), MANAGED.into()));
                    stored_wire.clone_from(&edited_wire);
                    return Some(json_reply(request["body"].clone()));
                }
                // An unexpected resend replaces the stored schema.
                stored_wire = request["body"].to_string();
                return None;
            }
            tenant.calls.push(("GET".into(), MANAGED.into()));
            Some(raw_json_reply(&stored_wire))
        });
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(1), "{base} → {edit}: {stderr}");
        assert!(
            stderr.contains("accepted but its result was not confirmed"),
            "{base} → {edit}: {stderr}"
        );
        assert_eq!(tenant.writes(), [("PUT", MANAGED)], "{base} → {edit}");
        assert_eq!(stored_wire, edited_wire, "{base} → {edit}");
        assert_eq!(tenant.repo, original_repo, "{base} → {edit}");
    });
}

#[test]
fn unconfirmed_object_delete_prints_scoped_recovery_for_a_late_delete() {
    let project = Project::new();
    let mut command = project.managed_command(true);
    command
        .current_dir(project.0.parent().unwrap())
        .args([
            "object",
            "delete",
            "widget",
            "--remove-mapping",
            "--force",
            "--yes",
            "--tenant=stub",
            "--project",
        ])
        .arg(&project.0);
    let mut fixture = Tenant::new(false).with_empty_widget_entry();
    let original_repo = fixture.repo.clone();
    fixture.managed["objects"][1]["schema"]["properties"]["n"] =
        json!({"type": "number", "default": 1.5});
    let mut pending_delete = None;
    let (output, mut tenant) = run_command(&project, command, fixture, |tenant, request, _| {
        if request["method"] == "PUT" && request["path"] == MANAGED {
            tenant.calls.push(("PUT".into(), MANAGED.into()));
            pending_delete = Some(request["body"].clone());
            return Some(json_reply(request["body"].clone()));
        }
        None
    });
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    let scope = format!("--tenant=stub --project={}", project.0.display());
    for text in [
        "Any decoded float anywhere in the schema blocks an automatic resend".into(),
        format!("Check the schema with `aic managed list {scope}`."),
        "If widget is still present, re-run the delete.".into(),
        format!(
            "If it is gone, run `aic managed relationship repair widget --empty-entry --dry-run {scope}` to inspect the leftover"
        ),
        format!(
            "then run `aic managed relationship repair widget --empty-entry {scope}` to apply the repair"
        ),
    ] {
        assert!(stderr.contains(&text), "missing {text:?}: {stderr}");
    }
    assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    assert_eq!(tenant.repo, original_repo);

    // The deletion becomes visible after the confirmation polls end.
    tenant.managed = pending_delete.unwrap();
    tenant.calls.clear();
    std::fs::remove_file(project.0.join(".aic/agent.sock")).unwrap();
    let (preview, tenant) = run(
        &project,
        &[
            "repair",
            "widget",
            "--empty-entry",
            "--dry-run",
            "--json",
            "--tenant=stub",
            "--project",
            project.0.to_str().unwrap(),
        ],
        tenant,
        |_, _, _| None,
    );
    assert!(
        preview.status.success(),
        "{}",
        String::from_utf8_lossy(&preview.stderr)
    );
    let body: Value = serde_json::from_slice(&preview.stdout).unwrap();
    assert_eq!(body["dry_run"], true);
    assert!(tenant.writes().is_empty());
    assert_eq!(tenant.repo, original_repo);
}

#[test]
fn accepted_delete_preserves_drift_even_if_later_reads_lag() {
    each_at_once([false, true], |landed| {
        let project = Project::new();
        let mut command = project.managed_command(true);
        command.args([
            "object",
            "delete",
            "widget",
            "--remove-mapping",
            "--force",
            "--yes",
            "--json",
        ]);
        let fixture = Tenant::new(false).with_empty_widget_entry();
        let base = fixture.managed.clone();
        let mut edited = base.clone();
        edited["objects"][1]["description"] = json!("concurrent edit");
        let mut schema_puts = 0;
        let mut readbacks = 0;
        let (output, tenant) = run_command(&project, command, fixture, |tenant, request, _| {
            if request["path"] != MANAGED {
                return None;
            }
            if request["method"] == "PUT" {
                schema_puts += 1;
                if schema_puts == 1 {
                    tenant.calls.push(("PUT".into(), MANAGED.into()));
                    tenant.managed = edited.clone();
                    if landed {
                        tenant.managed["objects"].as_array_mut().unwrap().remove(0);
                    }
                    return Some(json_reply(tenant.managed.clone()));
                }
            }
            if schema_puts == 1 && request["method"] == "GET" {
                readbacks += 1;
                // The first read sees the edit and still sees widget. The next
                // two lag and return the old base, then reads catch up.
                let stale = match readbacks {
                    1 => Some(&edited),
                    2 | 3 => Some(&base),
                    _ => None,
                };
                if let Some(stale) = stale {
                    tenant.calls.push(("GET".into(), MANAGED.into()));
                    return Some(json_reply(stale.clone()));
                }
            }
            None
        });
        let stderr = String::from_utf8_lossy(&output.stderr);
        if landed {
            assert!(output.status.success(), "{stderr}");
            assert_eq!(tenant.writes(), [("PUT", MANAGED), ("PUT", REPO_PUT)]);
        } else {
            assert_eq!(output.status.code(), Some(1), "{stderr}");
            assert!(
                stderr.contains("accepted but its result was not confirmed"),
                "{stderr}"
            );
            assert!(
                stderr.contains("config/managed changed since the write was planned"),
                "{stderr}"
            );
            assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
            assert_eq!(tenant.managed["objects"][0]["name"], "widget");
            assert!(output.stdout.is_empty());
        }
        assert_eq!(
            tenant.managed["objects"].as_array().unwrap().last(),
            Some(&edited["objects"][1])
        );
    });
}

#[test]
fn unconfirmed_bare_delete_with_an_identical_base_skips_the_redundant_get() {
    let project = Project::new();
    let mut command = project.managed_command(true);
    command.args(["object", "delete", "widget", "--yes", "--json"]);
    let mut schema_puts = 0;
    let mut readbacks = 0;
    let (output, tenant) = run_command(
        &project,
        command,
        Tenant::new(false),
        |tenant, request, _| {
            if request["path"] != MANAGED {
                return None;
            }
            if request["method"] == "PUT" {
                schema_puts += 1;
                if schema_puts == 1 {
                    tenant.calls.push(("PUT".into(), MANAGED.into()));
                    return Some(json_reply(tenant.managed.clone()));
                }
            }
            if schema_puts == 1 && request["method"] == "GET" {
                readbacks += 1;
                if readbacks == 3 {
                    return Some(
                        json!({"type": "api_error", "status": 503, "body": "redundant retry GET"}),
                    );
                }
            }
            None
        },
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stderr}");
    assert_eq!(
        readbacks, 2,
        "only the read-back and post-backoff comparison"
    );
    assert_eq!(tenant.writes(), [("PUT", MANAGED), ("PUT", MANAGED)]);
    assert_eq!(tenant.managed["objects"][0]["name"], "holder");
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["deleted"], "widget");
}

#[test]
fn unconfirmed_object_rename_and_delete_recheck_guarded_documents_before_resending() {
    enum Edit {
        Mapping,
        Schema,
        None,
    }
    let cases = [true, false]
        .into_iter()
        .flat_map(|rename| [Edit::Mapping, Edit::Schema, Edit::None].map(|edit| (rename, edit)));
    each_at_once(cases, |(rename, edit)| {
        let project = Project::new();
        let with_entry = Tenant::new(false).with_empty_widget_entry();
        let entry = with_entry.repo["resourceMapping"]["genericMapping"]["managed/widget"].clone();
        let fixture = if rename {
            Tenant::new(false)
        } else {
            with_entry
        };
        let mut expected_schema = fixture.managed.clone();
        let mut command = project.managed_command(true);
        if rename {
            command.args(["object", "rename", "widget", "gadget", "--yes", "--json"]);
        } else {
            command.args([
                "object",
                "delete",
                "widget",
                "--remove-mapping",
                "--force",
                "--yes",
                "--json",
            ]);
        }
        let mut acknowledged = false;
        let mut edited = false;
        let (output, tenant) = run_command(&project, command, fixture, |tenant, request, _| {
            if request["path"] == MANAGED && request["method"] == "PUT" && !acknowledged {
                acknowledged = true;
                tenant.calls.push(("PUT".into(), MANAGED.into()));
                return Some(json_reply(tenant.managed.clone()));
            }
            if acknowledged && !edited && request["method"] == "GET" {
                match edit {
                    Edit::Mapping if request["path"] == MANAGED => {
                        let slot =
                            &mut tenant.repo["resourceMapping"]["genericMapping"]["managed/widget"];
                        if rename {
                            *slot = entry.clone();
                        } else {
                            slot["extra"] = true.into();
                        }
                        edited = true;
                    }
                    Edit::Schema if request["path"] == REPO => {
                        // Edit while the retry's repo guard is reading.
                        tenant.managed["objects"][1]["description"] = "concurrent edit".into();
                        expected_schema = tenant.managed.clone();
                        edited = true;
                    }
                    _ => {}
                }
            }
            None
        });
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(acknowledged);
        if !matches!(edit, Edit::None) {
            assert!(edited, "{stderr}");
            assert_eq!(output.status.code(), Some(1), "{stderr}");
            assert!(
                stderr.contains(
                    "An earlier config/managed PUT was accepted but its result was not confirmed"
                ),
                "{stderr}"
            );
            let reason = match edit {
                Edit::Mapping if rename => "refusing to rename widget",
                Edit::Mapping => "differs in extra",
                Edit::Schema => "config/managed changed since the write was planned",
                Edit::None => unreachable!(),
            };
            assert!(stderr.contains(reason), "{stderr}");
            assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
            assert_eq!(tenant.managed, expected_schema);
            assert!(output.stdout.is_empty());
        } else {
            assert!(output.status.success(), "{stderr}");
            let mut expected = vec![("PUT", MANAGED), ("PUT", MANAGED)];
            if !rename {
                expected.push(("PUT", REPO_PUT));
            }
            assert_eq!(tenant.writes(), expected);
            let undo = std::fs::read_to_string(project.0.join(".aic/undo.log")).unwrap();
            assert_eq!(undo.lines().count(), 1);
        }
    });
}

#[test]
fn object_delete_reports_confirmed_schema_and_backup_in_json_after_a_repo_put_502() {
    let project = Project::new();
    let fixture = Tenant::new(false).with_empty_widget_entry();
    let original_repo = fixture.repo.clone();
    let mut command = project.managed_command(true);
    command.args([
        "object",
        "delete",
        "widget",
        "--remove-mapping",
        "--force",
        "--yes",
        "--json",
    ]);
    let (output, tenant) = run_command(&project, command, fixture, |tenant, request, _| {
        (request["method"] == "PUT" && request["path"] == REPO_PUT).then(|| {
            tenant.api(request);
            json!({"type":"api_error","status":502,"body":"fixture: reply lost after write"})
        })
    });
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("whether it landed is unknown"), "{stderr}");
    assert!(
        stderr.contains("repair widget --empty-entry --dry-run --tenant=stub"),
        "{stderr}"
    );
    assert_eq!(tenant.writes(), [("PUT", MANAGED), ("PUT", REPO_PUT)]);
    assert!(
        tenant.repo["resourceMapping"]["genericMapping"]
            .get("managed/widget")
            .is_none()
    );
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["deleted"], "widget");
    assert_eq!(body["schema_delete_confirmed"], true);
    let cleanup = &body["mapping_cleanup"];
    assert_eq!(cleanup["status"], "send_failed");
    assert!(cleanup["error"].as_str().unwrap().contains("502"));
    let backup: Value =
        serde_json::from_slice(&std::fs::read(cleanup["backup"].as_str().unwrap()).unwrap())
            .unwrap();
    assert_eq!(backup, original_repo);
}

#[test]
fn object_delete_leftover_hint_reuses_the_resolved_tenant_and_explicit_project() {
    let project = Project::new();
    let mut config = std::fs::OpenOptions::new()
        .append(true)
        .open(project.0.join(".aic/config.toml"))
        .unwrap();
    writeln!(
        config,
        "\n[[tenant]]\nname = \"other tenant\"\nbase_url = \"https://tenant.example.com\"\ntheme = \"production\"\nscopes = []"
    ).unwrap();
    let mut command = project.managed_command(true);
    command
        .current_dir(project.0.parent().unwrap())
        .args([
            "object",
            "delete",
            "widget",
            "--tenant",
            "other tenant",
            "--yes",
            "--project",
        ])
        .arg(&project.0);
    let (output, tenant) = run_command(
        &project,
        command,
        Tenant::new(false).with_empty_widget_entry(),
        |_, request, _| {
            assert_eq!(request["tenant"], "other tenant");
            None
        },
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stderr}");
    let hint = stderr
        .lines()
        .find_map(|line| {
            let (_, command) = line.split_once("run `aic ")?;
            command.strip_suffix('`')
        })
        .expect("printed repair hint");
    assert!(hint.contains("--tenant='other tenant'"), "{hint}");
    assert!(hint.contains("--project="), "{hint}");
    std::fs::remove_file(project.0.join(".aic/agent.sock")).unwrap();
    let mut command = Command::new("sh");
    command
        .args([
            "-c",
            &format!("exec \"$1\" {hint} --no-prompt --dry-run"),
            "repair-hint",
            env!("CARGO_BIN_EXE_aic"),
        ])
        .current_dir(project.0.parent().unwrap())
        .env_remove("AIC_PROJECT")
        .env("XDG_DATA_HOME", project.0.join("data"))
        .env("XDG_STATE_HOME", project.0.join("state"))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let (output, tenant) = run_command(&project, command, tenant, |_, request, _| {
        assert_eq!(request["tenant"], "other tenant");
        None
    });
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        tenant
            .calls
            .iter()
            .filter(|(method, _)| method == "PUT")
            .count(),
        1
    );
}

#[test]
fn object_delete_cleanup_requires_both_operation_and_production_consent() {
    for (flag, reason) in [
        ("--force", "production"),
        ("--yes", "requires confirmation"),
    ] {
        let project = Project::new();
        let (output, tenant) = run_object(
            &project,
            &["delete", "widget", "--remove-mapping", flag],
            Tenant::new(false).with_empty_widget_entry(),
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            !output.status.success() && stderr.contains(reason),
            "{stderr}"
        );
        assert!(tenant.writes().is_empty());
        assert!(!project.0.join(".aic/undo.log").exists());
    }
}

#[test]
fn object_rename_refuses_an_empty_per_type_entry_and_allows_no_entry() {
    let (refused, tenant) = run_object(
        &Project::new(),
        &["rename", "widget", "renamed", "--yes"],
        Tenant::new(false).with_empty_widget_entry(),
    );
    let stderr = String::from_utf8_lossy(&refused.stderr);
    assert!(!refused.status.success(), "{stderr}");
    assert!(
        stderr.contains("per-type entry for managed/widget") && stderr.contains("ou=widget"),
        "{stderr}"
    );
    assert!(tenant.writes().is_empty());
    let (allowed, tenant) = run_object(
        &Project::new(),
        &["rename", "widget", "renamed", "--yes"],
        Tenant::new(false),
    );
    assert!(
        allowed.status.success(),
        "{}",
        String::from_utf8_lossy(&allowed.stderr)
    );
    assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    assert_eq!(tenant.managed["objects"][0]["name"], "renamed");
}

#[test]
fn hook_edit_after_consent_inventory_refuses_before_any_write() {
    for set in [true, false] {
        let project = Project::new();
        let capture = project.0.join("capture.json");
        let mut args = if set {
            set_args().to_vec()
        } else {
            map_args(&capture).to_vec()
        };
        args.push("--force");
        let mut changed = false;
        let (output, tenant) = run(&project, &args, Tenant::new(!set), |tenant, request, _| {
            if request["path"] == SYNC && !changed {
                // The planned managed read saw the original hook. The next
                // read after consent must see the operator's edit.
                changed = true;
                tenant.managed["objects"][0]["onCreate"]["source"] = json!("edited");
            }
            None
        });
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(changed, "{stderr}");
        assert_eq!(output.status.code(), Some(1), "{stderr}");
        assert!(stderr.contains("changed since consent"), "{stderr}");
        assert!(tenant.writes().is_empty(), "{:?} {stderr}", tenant.writes());
        assert_eq!(tenant.managed["objects"][0]["onCreate"]["source"], "edited");
        assert!(!project.0.join(".aic/undo.log").exists());
        assert!(!capture.exists());
    }
}

#[test]
fn observed_managed_drift_refuses_without_writing_or_recording_undo() {
    let project = Project::new();
    let mut args = set_args().to_vec();
    args.push("--force");
    let mut surveys = 0;
    let (output, tenant) = run(&project, &args, Tenant::new(false), |tenant, request, _| {
        if request["path"] == SYNC {
            surveys += 1;
            if surveys == 2 {
                tenant.managed["objects"][0]["onCreate"]["source"] = json!("edited");
            }
        }
        None
    });
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains("config/managed changed since the write was planned"),
        "{stderr}"
    );
    assert!(tenant.writes().is_empty(), "{:?}", tenant.writes());
    assert_eq!(tenant.managed["objects"][0]["onCreate"]["source"], "edited");
    assert!(
        !project.0.join(".aic/undo.log").exists(),
        "the refused write left an undo entry"
    );
}

#[test]
fn busy_undo_log_refuses_relationship_set_before_the_final_schema_read() {
    let project = Project::new();
    let undo_path = project.0.join(".aic/undo.log");
    let lock =
        std::fs::File::create(pingone_aic_manager::statefile::lock_path(&undo_path)).unwrap();
    lock.lock().unwrap();
    let mut args = set_args().to_vec();
    args.push("--force");
    let mut surveys = 0;
    let mut schema_reads_after_consent = 0;
    let (output, tenant) = run(&project, &args, Tenant::new(false), |tenant, request, _| {
        if request["method"] == "GET" {
            if request["path"] == SYNC {
                surveys += 1;
                if surveys == 2 {
                    tenant.managed["objects"][0]["onCreate"]["source"] = json!("concurrent edit");
                }
            }
            if surveys == 2 && request["path"] == MANAGED {
                schema_reads_after_consent += 1;
            }
        }
        None
    });
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(surveys, 2, "{stderr}");
    assert_eq!(schema_reads_after_consent, 0, "{stderr}");
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("undo log is busy"), "{stderr}");
    assert!(tenant.writes().is_empty(), "{:?} {stderr}", tenant.writes());
    assert_eq!(
        tenant.managed["objects"][0]["onCreate"]["source"],
        "concurrent edit"
    );
    assert!(!undo_path.exists(), "the refused write left undo history");
}

fn reported_writes(set: bool) -> Value {
    if set {
        json!(["config/managed", "config/repo.ds"])
    } else {
        json!(["config/repo.ds"])
    }
}

fn stopped_report(output: &Output, set: bool, capture: &Path) -> Value {
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    let body: Value = serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|error| panic!("missing progress JSON: {error}; {stderr}"));
    assert_eq!(body["confirmed_writes"], reported_writes(set), "{body}");
    assert!(stderr.contains("config/repo.ds"), "{stderr}");
    if set {
        assert!(stderr.contains("config/managed"), "{stderr}");
        assert_eq!(body["changed"].as_array().unwrap().len(), 2, "{body}");
    } else {
        assert_eq!(body["complete"], false, "{body}");
        assert_eq!(body["capture"], capture.to_str().unwrap(), "{body}");
        assert_eq!(body["restored"], json!([]), "{body}");
        let journal: Value = serde_json::from_slice(&std::fs::read(capture).unwrap()).unwrap();
        assert_eq!(journal[0]["state"], "switching", "{journal}");
    }
    body
}

#[test]
fn stale_consent_after_config_writes_reports_and_refuses_before_first_create() {
    for set in [true, false] {
        let project = Project::new();
        let capture = project.0.join("capture.json");
        let mut args = if set {
            set_args().to_vec()
        } else {
            map_args(&capture).to_vec()
        };
        args.push("--force");
        let (output, tenant) = run(&project, &args, Tenant::new(!set), |tenant, request, _| {
            if request["method"] == "PUT" && request["path"].as_str().unwrap().starts_with(REPO) {
                tenant.managed["objects"][0]["onCreate"]["source"] = json!("edited");
            }
            None
        });
        let body = stopped_report(&output, set, &capture);
        let activation = &body["storage_activation"];
        assert_eq!(activation["outcome"], "refused", "{body}");
        assert_eq!(activation["objects"].as_array().unwrap().len(), 2);
        assert!(
            activation["objects"]
                .as_array()
                .unwrap()
                .iter()
                .all(|object| object["outcome"] == "refused")
        );
        assert!(tenant.writes().iter().all(|(method, _)| *method == "PUT"));
    }
}

#[test]
fn later_probe_refuses_drift_on_its_mapping_target_and_preserves_earlier_id() {
    for set in [true, false] {
        let project = Project::new();
        let capture = project.0.join("capture.json");
        let mut args = if set {
            set_args().to_vec()
        } else {
            map_args(&capture).to_vec()
        };
        args.push("--force");
        args.extend(["--probe-prefix", "fixture-"]);
        let mut id = String::new();
        let mut fixture = Tenant::new(!set);
        fixture.managed["objects"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "name":"observer","schema":{"type":"object","properties":{}},
                "onCreate":{"type":"text/javascript","source":"original"}
            }));
        fixture.sync = json!({"mappings":[
            {"name":"watchWidgets","source":"managed/widget","target":"managed/observer"}
        ]});
        let (output, tenant) = run(&project, &args, fixture, |tenant, request, _| {
            let method = request["method"].as_str().unwrap();
            let path = request["path"].as_str().unwrap();
            if method == "POST" && path == "/openidm/managed/holder?_action=create" {
                id = request["body"]["_id"].as_str().unwrap().to_owned();
                tenant.calls.push((method.into(), path.into()));
                return Some(json_reply(json!({"_id":id})));
            }
            if method == "GET"
                && !id.is_empty()
                && path == format!("/openidm/managed/holder/{id}?_fields=_id")
            {
                return Some(json_reply(json!({"_id":id})));
            }
            if method == "DELETE"
                && !id.is_empty()
                && path == format!("/openidm/managed/holder/{id}")
            {
                tenant.calls.push((method.into(), path.into()));
                tenant.managed["objects"][2]["onCreate"]["source"] = json!("edited");
                return Some(
                    json!({"type":"api_error","status":403,"body":"fixture: keep recovery evidence"}),
                );
            }
            None
        });
        assert!(id.starts_with("fixture-"));
        let body = stopped_report(&output, set, &capture);
        let activation = &body["storage_activation"];
        assert_eq!(activation["outcome"], "refused", "{body}");
        assert_eq!(
            activation["objects"][0]["outcome"], "not_confirmed",
            "{body}"
        );
        assert_eq!(activation["objects"][0]["id"], id, "{body}");
        assert_eq!(activation["objects"][1]["outcome"], "refused", "{body}");
        assert_eq!(
            tenant
                .writes()
                .iter()
                .filter(|(method, _)| *method == "POST")
                .count(),
            1
        );
        assert!(String::from_utf8_lossy(&output.stderr).contains(&id));
    }
}

#[test]
fn later_probe_inventory_timeout_refuses_and_reports_confirmed_writes() {
    each_at_once([false, true], |set| {
        let project = Project::new();
        let capture = project.0.join("capture.json");
        let mut args = if set {
            set_args().to_vec()
        } else {
            map_args(&capture).to_vec()
        };
        args.push("--force");

        let mut held = false;
        let (output, tenant) = run(&project, &args, Tenant::new(!set), |tenant, request, _| {
            if request["path"] == SYNC
                && tenant
                    .writes()
                    .contains(&("POST", "/openidm/managed/holder?_action=create"))
            {
                assert!(!held);
                held = true;
                // Keep this request open until the child exits. Reaching it
                // proves the second survey started before the probe deadline.
                return Some(json!({"fixture_hold":true}));
            }
            None
        });
        assert!(held, "the later survey never started: {output:?}");
        let body = stopped_report(&output, set, &capture);
        let activation = &body["storage_activation"];
        assert_eq!(activation["outcome"], "refused", "{body}");
        assert_eq!(activation["interrupted"], false, "{body}");
        assert_eq!(
            activation["objects"][0]["outcome"], "not_confirmed",
            "{body}"
        );
        assert_eq!(activation["objects"][1]["outcome"], "refused", "{body}");
        assert!(
            activation["objects"][1]["detail"]
                .as_str()
                .unwrap()
                .contains("inventory could not be re-read"),
            "{body}"
        );
        assert_eq!(
            tenant
                .writes()
                .into_iter()
                .filter(|(method, _)| *method == "POST")
                .collect::<Vec<_>>(),
            [("POST", "/openidm/managed/holder?_action=create")]
        );
    });
}

#[test]
fn sigint_cancels_the_first_postwrite_survey_and_reports_confirmed_writes() {
    for set in [true, false] {
        let project = Project::new();
        let capture = project.0.join("capture.json");
        let mut args = if set {
            set_args().to_vec()
        } else {
            map_args(&capture).to_vec()
        };
        args.push("--force");
        let mut signalled = false;
        let (output, tenant) = run(
            &project,
            &args,
            Tenant::new(!set),
            |tenant, request, pid| {
                if request["path"] == SYNC
                    && tenant
                        .writes()
                        .iter()
                        .any(|(_, path)| path.starts_with(REPO))
                {
                    assert!(!signalled);
                    signalled = true;
                    assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGINT) }, 0);
                    // Do not answer this request. Only cancellation can let the
                    // command report the writes rather than wait on the survey.
                    return Some(json!({"fixture_hold":true}));
                }
                None
            },
        );
        assert!(signalled, "{output:?}");
        let body = stopped_report(&output, set, &capture);
        assert_eq!(body["storage_activation"]["interrupted"], true, "{body}");
        assert!(
            body["storage_activation"]["objects"]
                .as_array()
                .unwrap()
                .iter()
                .all(|object| object.get("id").is_none()),
            "{body}"
        );
        assert!(tenant.writes().iter().all(|(method, _)| *method == "PUT"));
    }
}

#[test]
fn production_set_observes_probe_consent_undo_and_put_order() {
    for force in [false, true] {
        let project = Project::new();
        let undo = project.0.join(".aic/undo.log");
        let mut args = set_args().to_vec();
        if force {
            args.push("--force");
        }
        let mut undo_on_first_survey = None;
        let mut undo_on_managed_put = None;
        let (output, tenant) = run(&project, &args, Tenant::new(false), |_, request, _| {
            if request["path"] == SYNC && undo_on_first_survey.is_none() {
                undo_on_first_survey = Some(undo.exists());
            }
            if request["method"] == "PUT" && request["path"] == MANAGED {
                undo_on_managed_put = Some((undo.exists(), request["confirmed_prod"] == true));
            }
            None
        });
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(undo_on_first_survey, Some(false), "{stderr}");
        if force {
            assert_eq!(output.status.code(), Some(0), "{stderr}");
            assert_eq!(undo_on_managed_put, Some((true, true)), "{stderr}");
            assert!(undo.exists());
        } else {
            assert_eq!(output.status.code(), Some(1), "{stderr}");
            assert!(
                stderr.contains("storage activation probe requires confirmation"),
                "{stderr}"
            );
            assert!(tenant.writes().is_empty(), "{:?}", tenant.writes());
            assert!(!undo.exists());
        }
    }
}

fn assert_first_managed_put_refusal_retires_undo(reply: Value, message: &str) {
    let project = Project::new();
    let mut args = set_args().to_vec();
    args.push("--force");
    let (output, tenant) = run(&project, &args, Tenant::new(false), |tenant, request, _| {
        if request["method"] == "PUT" && request["path"] == MANAGED {
            tenant.calls.push(("PUT".into(), MANAGED.into()));
            return Some(reply.clone());
        }
        None
    });
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains(message), "{stderr}");
    assert_eq!(tenant.managed, managed(false));
    assert_eq!(tenant.writes(), [("PUT", MANAGED)]);
    let history = DiskLog::load(project.0.join(".aic/undo.log"))
        .unwrap()
        .list(10);
    assert_eq!(history.len(), 1, "{history:?}");
    assert_eq!(history[0].status, EntryStatus::Expired, "{history:?}");
}

#[test]
fn first_managed_put_rejection_retires_undo() {
    assert_first_managed_put_refusal_retires_undo(
        json!({"type":"api_error","status":403,"body":"fixture: config write denied"}),
        "403 fixture: config write denied",
    );
}

#[test]
fn locked_agent_refusal_retires_undo() {
    assert_first_managed_put_refusal_retires_undo(json!({"type":"locked"}), "agent is locked");
}

#[test]
fn production_guard_refusal_retires_undo() {
    assert_first_managed_put_refusal_retires_undo(
        json!({"type":"prod_confirm_required"}),
        "Prod write confirmation required",
    );
}

#[test]
fn uncertain_managed_put_outcomes_keep_a_non_executable_trace() {
    for scenario in [
        "applied 500",
        "lost response",
        "missing agent reply",
        "malformed agent reply",
        "untyped lock message",
        "request timeout",
        "rejected retry",
    ] {
        let project = Project::new();
        let mut args = set_args().to_vec();
        args.push("--force");
        let mut attempts = 0;
        let (output, tenant) = run(&project, &args, Tenant::new(false), |tenant, request, _| {
            if request["method"] != "PUT" || request["path"] != MANAGED {
                return None;
            }
            attempts += 1;
            tenant.calls.push(("PUT".into(), MANAGED.into()));
            Some(match scenario {
                "applied 500" => {
                    tenant.managed = request["body"].clone();
                    json!({"type":"api_error","status":500,"body":"fixture: write applied but response failed"})
                }
                "lost response" => json!({"type":"transport","message":"fixture: lost response"}),
                "missing agent reply" => {
                    tenant.managed = request["body"].clone();
                    json!({"fixture_raw":""})
                }
                "malformed agent reply" => json!({"fixture_raw":"not JSON\n"}),
                "untyped lock message" => json!({"type":"error","message":"agent is locked"}),
                "request timeout" => {
                    json!({"type":"api_error","status":408,"body":"fixture: request timed out"})
                }
                "rejected retry" if attempts == 1 => {
                    // The PUT was accepted but Q14 reads may still return the old document.
                    json_reply(request["body"].clone())
                }
                "rejected retry" => {
                    json!({"type":"api_error","status":403,"body":"fixture: retry denied"})
                }
                _ => unreachable!(),
            })
        });
        let stderr = String::from_utf8_lossy(&output.stderr);
        if scenario == "applied 500" {
            assert_eq!(output.status.code(), Some(0), "{stderr}");
            assert!(stderr.contains("a re-read shows every change"), "{stderr}");
            assert_ne!(tenant.managed, managed(false));
        } else {
            assert_eq!(output.status.code(), Some(1), "{scenario}: {stderr}");
        }
        assert_eq!(
            attempts,
            if scenario == "rejected retry" { 2 } else { 1 },
            "{scenario}"
        );
        let history = DiskLog::load(project.0.join(".aic/undo.log"))
            .unwrap()
            .list(10);
        assert_eq!(history.len(), 1, "{scenario}: {history:?}");
        assert_eq!(
            history[0].status,
            if scenario == "applied 500" {
                EntryStatus::Pending
            } else {
                EntryStatus::Expired
            },
            "{scenario}: {history:?}"
        );
    }
}

#[cfg(target_os = "linux")]
fn script_prompts(
    command: &mut Command,
    replies: &'static [(&'static str, &'static [u8])],
) -> std::thread::JoinHandle<(usize, String)> {
    use std::io::Read;
    use std::os::fd::FromRawFd;
    use std::os::unix::process::CommandExt;

    let mut master = -1;
    let mut slave = -1;
    assert_eq!(
        unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
            )
        },
        0,
        "openpty: {}",
        std::io::Error::last_os_error(),
    );
    let mut master = unsafe { std::fs::File::from_raw_fd(master) };
    let slave = unsafe { std::fs::File::from_raw_fd(slave) };
    command
        .stdin(slave.try_clone().unwrap())
        .stderr(slave)
        .env("TERM", "xterm");
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    std::thread::spawn(move || {
        let mut transcript = Vec::new();
        let mut pos = 0;
        let mut sent = 0;
        let mut bytes = [0; 1024];
        loop {
            let count = match master.read(&mut bytes) {
                Ok(0) => break,
                Ok(count) => count,
                Err(error) if error.raw_os_error() == Some(libc::EIO) => break,
                Err(error) => panic!("reading prompts: {error}"),
            };
            transcript.extend_from_slice(&bytes[..count]);
            if let Some((prompt, answer)) = replies.get(sent)
                && let Some(index) = transcript[pos..]
                    .windows(prompt.len())
                    .position(|w| w == prompt.as_bytes())
            {
                pos += index + prompt.len();
                master.write_all(answer).unwrap();
                sent += 1;
            }
        }
        (sent, String::from_utf8_lossy(&transcript).into_owned())
    })
}

#[cfg(target_os = "linux")]
#[test]
fn map_declines_probe_without_persisting_capture_or_switching() {
    let project = Project::new();
    let capture = project.0.join("capture.json");
    let mut command = project.command(false);
    command.args(map_args(&capture));
    let terminal = script_prompts(
        &mut command,
        &[
            ("map 1 pair(s), 0 links", b"y\r"),
            ("create, read, and delete one probe record", b"n\r"),
        ],
    );
    let (output, tenant) = run_command(&project, command, Tenant::new(true), |_, _, _| None);
    let (answered, transcript) = terminal.join().unwrap();
    assert_eq!(answered, 2, "{transcript}");
    assert!(
        !capture.exists(),
        "capture was saved after refusal: {transcript}"
    );
    assert!(tenant.writes().is_empty(), "{:?}", tenant.writes());
    assert_eq!(output.status.code(), Some(1), "{transcript}");
    assert!(transcript.contains("probe declined"), "{transcript}");
}
