//! CLI entry point and command compatibility for direct bearer authentication.
//! `aic::external` owns the credential and transport.

use super::Command;
use crate::aic::external::ExternalSession;
use crate::{Error, Result};

pub(super) async fn run(
    command: Option<Command>,
    variable: &str,
    host: Option<&str>,
) -> Result<()> {
    check_command(command.as_ref())?;
    let session = ExternalSession::from_env(variable, host)?;
    session
        .run(super::dispatch(
            command,
            &crate::scripts::cli::LivePushSyncRuntime,
        ))
        .await
}

fn check_command(command: Option<&Command>) -> Result<()> {
    use crate::managed::cli::{ManagedCommand, RelationshipCommand};
    use crate::mappings::cli::SyncCommand;
    use crate::promotion::cli::PromotionCommand;
    use crate::scripts::cli::ScriptCommand;

    let reason = match command {
        None => "select a CLI command that uses a tenant bearer",
        Some(
            Command::Agent { .. }
            | Command::Login { .. }
            | Command::Logout
            | Command::Stop
            | Command::Status
            | Command::Session { .. }
            | Command::Ctx { .. },
        ) => "this command manages the agent session or project context",
        Some(Command::Settings { .. } | Command::Workspace { .. }) => {
            "this command manages local project state"
        }
        Some(
            Command::Logs { .. }
            | Command::Sync {
                command: SyncCommand::Trace(_),
            }
            | Command::Script {
                command: ScriptCommand::Who { history: true, .. },
            },
        ) => "this command uses a log API key",
        Some(Command::JwtBearer { .. } | Command::Auth { .. }) => {
            "Trusted JWT and OAuth2 user-token commands use their own credentials"
        }
        Some(Command::Whoami {
            idm: true,
            host: None,
            ..
        }) => return Ok(()),
        Some(Command::Whoami { idm: true, .. }) => {
            "place --host before whoami to set the external bearer origin"
        }
        Some(Command::Whoami { .. }) => "use whoami --idm to diagnose a supplied token",
        Some(Command::Saml { command }) => {
            if crate::saml::cli::needs_tenant_auth(command) {
                return Ok(());
            }
            "this SAML command uses no bearer"
        }
        Some(
            Command::Promotion {
                command: PromotionCommand::Verify { .. },
            }
            | Command::Managed {
                command:
                    ManagedCommand::Relationship {
                        command: RelationshipCommand::CaptureLinks { .. },
                    },
            },
        ) => "this command compares two tenants and --bearer-env targets one origin",
        Some(
            Command::Esv { .. }
            | Command::Managed { .. }
            | Command::Idm { .. }
            | Command::Sync { .. }
            | Command::Journey { .. }
            | Command::Role { .. }
            | Command::Promotion { .. }
            | Command::Access { .. }
            | Command::Policy { .. }
            | Command::Oauth { .. }
            | Command::Secretmap { .. }
            | Command::Script { .. },
        ) => return Ok(()),
    };
    Err(Error::Config(format!(
        "--bearer-env is unavailable here. {reason}."
    )))
}

#[cfg(test)]
mod tests {
    use clap::Parser;

    use super::*;
    use crate::cli::Cli;

    #[tokio::test]
    async fn incompatible_verbs_refuse_the_flag_before_loading_the_token() {
        let cases: &[(&[&str], &str)] = &[
            (&["login"], "agent session"),
            (&["logout"], "agent session"),
            (&["stop"], "agent session"),
            (&["status"], "agent session"),
            (&["session", "login"], "agent session"),
            (&["agent"], "agent session"),
            (&["ctx", "list"], "project context"),
            (&["logs", "key", "show"], "log API key"),
            (&["logs", "grep", "needle"], "log API key"),
            (&["jwt-bearer", "key", "list"], "own credentials"),
            (&["whoami", "--token"], "whoami --idm"),
        ];
        for (args, reason) in cases {
            let cli = Cli::try_parse_from(
                ["aic", "--bearer-env", "MISSING_TOKEN"]
                    .into_iter()
                    .chain(args.iter().copied()),
            )
            .unwrap();
            let message = super::super::run(cli).await.unwrap_err().to_string();
            assert!(
                message.contains("--bearer-env") && message.contains(reason),
                "{message}"
            );
        }
    }

    #[test]
    fn root_host_coexists_with_whoami_host_and_the_bearer_flag_is_global() {
        let cli = Cli::try_parse_from([
            "aic",
            "--host",
            "https://tenant.example.com",
            "whoami",
            "--idm",
            "--bearer-env",
            "PIPELINE_TOKEN",
        ])
        .unwrap();
        assert_eq!(
            cli.bearer_host.as_deref(),
            Some("https://tenant.example.com")
        );
        assert_eq!(cli.bearer_env.as_deref(), Some("PIPELINE_TOKEN"));
        assert!(check_command(cli.command.as_ref()).is_ok());

        let cli = Cli::try_parse_from(["aic", "whoami", "--host", "tenant.example.com"]).unwrap();
        assert!(cli.bearer_host.is_none());
        assert!(
            matches!(cli.command, Some(Command::Whoami { host: Some(host), .. }) if host == "tenant.example.com")
        );
    }
}
