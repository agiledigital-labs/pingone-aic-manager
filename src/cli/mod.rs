//! `aic` CLI subcommands.
//!
//! Two layers:
//!   * agent lifecycle + auth (`agent`, `session`, `ctx`, `whoami`) — talks
//!     directly to the daemon over its socket.
//!   * resource commands (`esv list/get/set/delete/apply`, `esv secret …`,
//!     future `script`, `oauth2`, ...) — go through feature API modules,
//!     which are shared with the TUI. `external` selects a direct transport
//!     for `--bearer-env`. Mutations take `--yes` to confirm a
//!     write to a production-themed tenant (mirrors the TUI's prod guard). Do
//!     NOT add tenant-scoped HTTP via reqwest in here; everything tenant-
//!     facing belongs in `aic/` so both surfaces stay in sync.
//!
//! **Onboarding (creating a new tenant + service account) is TUI-only.**
//! The required flows mix browser cookies, interactive TOTP, and RSA
//! keygen; we haven't tried to script them. Run the TUI once per tenant.

pub(crate) mod diff;
mod external;
pub mod force;
pub(crate) mod identity;

use std::io::{BufRead, IsTerminal};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use clap::{CommandFactory, FromArgMatches, Parser, Subcommand};
use serde::Serialize;

use crate::agent::duration::{format_duration, parse_duration};
use crate::agent::{self, AgentClient, Request, Response};
use crate::aic::external::ExternalSession;
use crate::config::crypto::Dek;
use crate::config::operator::{self, NameSource, NetworkAccess, ResolvedOperator};
use crate::config::wraps::WrapsFile;
use crate::config::{self, ProjectConfig};
use crate::vault::auth;
use crate::{Error, Result};

/// The trailing section of `aic --help`.
///
/// Two of these are resolved BEFORE clap parses, so they are not discoverable
/// from a flag's own `[env: …]` annotation alone: `AIC_PROJECT` roots the
/// process, and `AIC_NO_PROMPT` is applied by `apply_no_prompt_env` after
/// parsing rather than by clap. Listing them here is the only place a reader
/// sees the whole set.
const AFTER_HELP: &str = "\
Environment:
  AIC_PROJECT     Project directory to root at; same as --project, which wins.
  AIC_NO_PROMPT   Set to 1/true/yes to imply --no-prompt.
  AIC_EDIT_LOG    Log level for ~/.local/share/aic/aic.<date>.log (default: info).

aic roots itself at the nearest ancestor directory containing .aic/, so it works
from any subdirectory of a project. Use --project (or AIC_PROJECT) to run it
from somewhere else entirely.";

#[derive(Parser, Debug)]
#[command(
    name = "aic",
    version,
    about = "AIC tenant TUI + CLI",
    long_about = None,
    disable_help_subcommand = true,
    after_help = AFTER_HELP,
)]
pub struct Cli {
    /// Run as if aic had started in <DIR> instead of the current directory.
    ///
    /// For callers that cannot choose their working directory: a script in a
    /// sibling repo, an editor task, a CI step. It stands in for the cwd, so
    /// the walk up to the project root and the `workspace/<tenant>/` tenant
    /// inference both start there — except that a <DIR> with no tenant of its
    /// own, in the same project as a cwd inside `workspace/<tenant>/`, keeps
    /// the cwd's tenant. Pointing it outside a project is an error, not a
    /// fallback to the cwd — a typo must not silently act on a different
    /// tenant.
    ///
    /// Also settable as AIC_PROJECT; this flag wins.
    #[arg(long, value_name = "DIR", global = true)]
    pub project: Option<PathBuf>,

    /// Disable all interactive prompts and fail when input is required.
    #[arg(long, global = true)]
    pub no_prompt: bool,

    /// Print each HTTP request to the tenant, and its status, on stderr.
    ///
    /// Shows the method, path, query and Accept-API-Version. Bodies are counted
    /// rather than shown, the host is left out, and what is a credential or a
    /// URL by name or shape is redacted. The rest of a path or a filter is
    /// shown as sent, so read a trace before sharing it.
    #[arg(long, global = true)]
    pub trace_http: bool,

    /// Read a supplied bearer token from this environment variable.
    #[arg(long, global = true, value_name = "VAR")]
    pub bearer_env: Option<String>,

    /// HTTPS tenant URL for --bearer-env. Place before the subcommand.
    #[arg(long = "host", value_name = "URL")]
    bearer_host: Option<String>,

    #[command(subcommand)]
    pub command: Option<Command>,
}

impl Cli {
    pub fn starts_tui(&self) -> bool {
        self.command.is_none()
            && self.bearer_env.is_none()
            && self.bearer_host.is_none()
            && !self.trace_http
    }
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// Run the agent (holds DEK + tokens in memory, hands out bearer tokens).
    /// By default runs attached to the current terminal — Ctrl-C to stop, logs
    /// to stderr. The TUI auto-spawns a detached copy via `--detach`.
    Agent {
        /// Spawn a detached child that runs the daemon loop, and exit. Stdio
        /// gets redirected to .aic/agent.log; setsid() puts the child in
        /// its own session so a terminal HUP doesn't kill it.
        #[arg(long)]
        detach: bool,
        /// Idle-lock timeout in seconds (default 3600, or whatever
        /// settings.toml specifies).
        #[arg(long)]
        idle_timeout: Option<u64>,
    },
    /// Unlock the keystore in the agent. Prompts for the master password.
    #[command(hide = true)]
    Login {
        /// Idle-lock timeout (for example, 1h20m).
        #[arg(long)]
        timeout: Option<String>,
        /// Read one password line from stdin instead of prompting on the TTY.
        #[arg(long)]
        password_stdin: bool,
    },
    /// Clear the agent's in-memory JWKs + tokens (but leave the agent running).
    #[command(hide = true)]
    Logout,
    /// Stop the agent process.
    #[command(hide = true)]
    Stop,
    /// Show agent state, current context, and cached-token expirations.
    #[command(hide = true)]
    Status,
    /// Manage the unlocked CLI session and agent lifecycle.
    Session {
        #[command(subcommand)]
        command: SessionCommand,
    },
    /// Manage the active tenant context for this project.
    Ctx {
        #[command(subcommand)]
        command: CtxCommand,
    },
    /// Inspect and change local project settings.
    Settings {
        #[command(subcommand)]
        command: SettingsCommand,
    },
    /// Mint and print a token for the current context (or `--tenant <name>`).
    Whoami {
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        #[arg(
            long,
            help = "Print only the full bearer token for scripting (the cached \
                    token when it still has at least 840s left, otherwise a \
                    freshly minted one). With --json the token is one field of \
                    the object, not the whole of stdout"
        )]
        token: bool,
        #[arg(
            long,
            help = "Print tenant, host, sa, operator, expires_at and expires_in \
                    as JSON. access_token is included only together with --token, \
                    so a script can read the expiry without decoding a token"
        )]
        json: bool,
        #[arg(
            long,
            value_name = "SECS",
            help = "Return the cached token only when it has at least this many \
                    seconds left; otherwise the agent mints a new one, still kept \
                    in memory. Replaces the 840s floor --token uses on its own, \
                    including a smaller floor. The CLI checks the reply expiry \
                    too, and refuses a short result without printing its token"
        )]
        min_ttl: Option<u32>,
        #[arg(
            long,
            conflicts_with_all = ["token", "min_ttl", "scope"],
            help = "Show how IDM sees the service-account token: the component, \
                    its IDM roles, and the scopes the token requested. Prints no \
                    token and no key. A management scope is not the IDM admin role"
        )]
        idm: bool,
        #[arg(
            id = "scope",
            long = "scope",
            value_name = "SCOPE",
            conflicts_with_all = ["idm", "min_ttl"],
            help = "Mint a token that carries only this scope, repeated for each \
                    one. Each scope has to be one this install already requests. \
                    The agent mints it for this call and does not cache it in \
                    place of the normal token. A scope the service account does \
                    not hold fails the whole request"
        )]
        scopes: Vec<String>,
        #[arg(
            long,
            value_name = "URL-OR-HOST",
            help = "Mint the token for the context whose host this URL names \
                    (without --tenant), and refuse, printing no token, unless it \
                    is the tenant's own host or one of its custom domains. Pass the \
                    URL your request will go to: `curl -H \"Authorization: Bearer \
                    $(aic whoami --token --host \"$URL\")\" \"$URL\"`"
        )]
        host: Option<String>,
    },
    /// ESV operations (variables, secrets).
    Esv {
        #[command(subcommand)]
        command: crate::esv::cli::EsvCommand,
    },
    /// IDM managed-object schema inspection (hooks sync via `aic script`).
    Managed {
        #[command(subcommand)]
        command: crate::managed::cli::ManagedCommand,
    },
    /// Local IDM managed-object record store and query commands.
    Idm {
        #[command(subcommand)]
        command: crate::idmstore::cli::IdmCommand,
    },
    /// IDM sync-queue diagnostics and reconciliation control.
    Sync {
        #[command(subcommand)]
        command: crate::mappings::cli::SyncCommand,
    },
    /// Audit/debug log fetch and API-key management.
    Logs {
        #[command(subcommand)]
        command: crate::logs::cli::LogsCommand,
    },
    /// Journey (authentication tree) inspection and export.
    Journey {
        #[command(subcommand)]
        command: crate::journey::cli::JourneyCommand,
    },
    /// Promotion: lock state, status, reports and live verify; lock, dry-run,
    /// promote and unlock.
    Promotion {
        #[command(subcommand)]
        command: crate::promotion::cli::PromotionCommand,
    },
    /// IDM internal roles with caller-chosen ids.
    Role {
        #[command(subcommand)]
        command: crate::roles::cli::RoleCommand,
    },
    /// AM policies: resource types, policy sets and the PDP.
    Policy {
        #[command(subcommand)]
        command: crate::policy::cli::PolicyCommand,
    },
    /// IDM config/access authorization rules.
    Access {
        #[command(subcommand)]
        command: crate::access::cli::AccessCommand,
    },
    /// Trusted JWT Issuer setup and inspection.
    JwtBearer {
        #[command(subcommand)]
        command: crate::jwtbearer::cli::JwtBearerCommand,
    },
    /// Mint an OAuth2 access token as an end user.
    Auth {
        #[command(flatten)]
        options: crate::jwtbearer::cli::AuthOptions,
    },
    /// OAuth2 client inspection and export.
    Oauth {
        #[command(subcommand)]
        command: crate::oauth::cli::OauthCommand,
    },
    /// SAML 2.0 entity providers, metadata and certificate rotation.
    Saml {
        #[command(subcommand)]
        command: crate::saml::cli::SamlCommand,
    },
    /// Secret mappings from AM labels to ESV secrets.
    Secretmap {
        #[command(subcommand)]
        command: crate::secretmap::cli::SecretmapCommand,
    },
    /// Scaffold / refresh the local script workspace tree.
    Workspace {
        #[command(subcommand)]
        command: crate::scripts::cli::WorkspaceCommand,
    },
    /// Script workspace sync (AM scripts + IDM endpoints).
    Script {
        #[command(subcommand)]
        command: crate::scripts::cli::ScriptCommand,
    },
}

#[derive(Subcommand, Debug)]
pub enum CtxCommand {
    /// List tenants defined in `.aic/config.toml`.
    List {
        #[arg(long, help = "Print tenants as JSON")]
        json: bool,
        /// Also read each tenant's custom domains from the tenant (one call
        /// per realm per tenant; needs an unlocked agent and
        /// fr:idc:custom-domain:*).
        #[arg(long)]
        domains: bool,
    },
    /// Print the tenant commands here would target, and why.
    ///
    /// The effective tenant goes to stdout alone, so `$(aic ctx current)`
    /// still captures a bare name; where it came from — `--tenant`, the
    /// `workspace/<tenant>/` directory, the stored context or
    /// `default_tenant` — goes to stderr, with the stored context named
    /// separately when it is not the one in effect.
    #[command(visible_alias = "show")]
    Current {
        #[arg(long, help = "Explain this tenant instead")]
        tenant: Option<String>,
    },
    /// Switch to a different tenant.
    Use { tenant: String },
    /// Show the scopes this install's service account holds on a tenant, and
    /// the ones its tokens request; `--add` makes its tokens request a scope
    /// the tenant already grants.
    ///
    /// A tenant onboarded before a scope joined the onboarding set may lack it
    /// on either side — onboarding age cannot say which, so this shows both
    /// lists. The SA cannot grant itself one — that is an admin's job in
    /// the console — so `--add` edits only `.aic/config.toml`, and refuses a
    /// scope the tenant has not granted.
    Scopes {
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        #[arg(
            long = "add",
            value_name = "SCOPE",
            help = "Request this already-granted scope (repeatable)"
        )]
        add: Vec<String>,
    },
    /// Remove a tenant entry and the local artifacts the planner offers.
    Rm {
        tenant: String,
        #[command(flatten)]
        options: crate::offboard::cli::RmOptions,
    },
}

#[derive(Subcommand, Debug)]
pub enum SessionCommand {
    /// Unlock the keystore in the agent. Prompts for the master password.
    Login {
        /// Idle-lock timeout (for example, 1h20m).
        #[arg(long)]
        timeout: Option<String>,
        /// Read one password line from stdin instead of prompting on the TTY.
        #[arg(long)]
        password_stdin: bool,
    },
    /// Clear the agent's in-memory JWKs + tokens (but leave the agent running).
    Logout,
    /// Stop the agent process.
    Stop,
    /// Show agent state, current context, and cached-token expirations.
    Status,
}

#[derive(Subcommand, Debug)]
pub enum SettingsCommand {
    /// List every user-configurable setting and whether its value is derived.
    List,
    /// Print one effective setting value.
    Get { key: String },
    /// Persist one setting value.
    Set { key: String, value: String },
}

static NO_PROMPT: AtomicBool = AtomicBool::new(false);

pub(crate) fn prompting_disabled() -> bool {
    NO_PROMPT.load(Ordering::Relaxed)
}

impl Command {
    fn needs_tenant_auth(&self) -> bool {
        match self {
            Self::Whoami { .. }
            | Self::Esv { .. }
            | Self::Managed { .. }
            | Self::Idm { .. }
            | Self::Sync { .. }
            | Self::Logs { .. }
            | Self::Journey { .. }
            | Self::Role { .. }
            | Self::Promotion { .. }
            | Self::Access { .. }
            | Self::Policy { .. }
            | Self::JwtBearer { .. }
            | Self::Auth { .. }
            | Self::Oauth { .. }
            | Self::Secretmap { .. }
            | Self::Workspace { .. }
            | Self::Script { .. } => true,
            // `ctx` is the one group that splits. `list`/`current`/`use` are
            // config reads that must keep working against a locked agent —
            // `ctx use` is how you pick a tenant *before* unlocking — but
            // `ctx rm` reads three vault artifacts and withdraws a signing key
            // from the tenant, so it needs the same preflight as any write.
            // Without this it skips the unlock and fails deeper in, on
            // whatever error a locked daemon happens to return.
            Self::Ctx { command } => {
                matches!(command, CtxCommand::Rm { .. } | CtxCommand::Scopes { .. })
            }
            // `saml metadata` is a local file rewrite. Classifying the group
            // as `true` would force an unlock for a transform that never
            // talks to a tenant. The inner match is what later import/export
            // verbs have to update.
            Self::Saml { command } => crate::saml::cli::needs_tenant_auth(command),
            Self::Agent { .. }
            | Self::Login { .. }
            | Self::Logout
            | Self::Stop
            | Self::Status
            | Self::Session { .. }
            | Self::Settings { .. } => false,
        }
    }
}

pub async fn run(cli: Cli) -> Result<()> {
    NO_PROMPT.store(cli.no_prompt, Ordering::Relaxed);
    if cli.trace_http {
        if cli.command.is_none() {
            return Err(Error::Config(
                "--trace-http needs a subcommand; the TUI has nowhere to print a trace".into(),
            ));
        }
        if matches!(cli.command, Some(Command::Agent { .. })) {
            return Err(Error::Config(
                "--trace-http traces a command's own calls; the agent does not take it".into(),
            ));
        }
        let config = match ProjectConfig::load() {
            Ok(config) => config,
            // A command that reaches a tenant loads the config too, and fails
            // on it; `session stop` does not, and has to work. Only a bearer
            // from the environment could send with these hosts unread.
            Err(_) if cli.bearer_env.is_none() => None,
            Err(error) => return Err(error),
        };
        crate::http_trace::enable(
            config
                .iter()
                .flat_map(|config| &config.tenants)
                .map(|tenant| tenant.base_url.as_str()),
        );
    }
    if let Some(variable) = cli.bearer_env {
        return external::run(cli.command, &variable, cli.bearer_host.as_deref()).await;
    }
    if cli.bearer_host.is_some() {
        return Err(Error::Config(
            "--host before the subcommand requires --bearer-env".into(),
        ));
    }
    // Machine output — a bare token for `$(…)`, key material — stays bare on
    // both streams: no banner, no unlock chatter.
    let quiet = matches!(
        cli.command.as_ref(),
        Some(Command::Auth {
            options: crate::jwtbearer::cli::AuthOptions { token: true, .. }
        }) | Some(Command::Whoami { token: true, .. })
    ) || matches!(
            cli.command.as_ref(),
            Some(Command::JwtBearer { command })
                if crate::jwtbearer::cli::quiet_preflight(command)
    );
    // Before the unlock prompt, so an operator sees which tenant they are
    // unlocking for before they type a password.
    if let Some(resolution) = cli.command.as_ref().and_then(invocation_banner)
        && !quiet
    {
        resolution.announce();
    }
    if cli.command.as_ref().is_some_and(Command::needs_tenant_auth) {
        ensure_agent_unlocked_internal(false, !quiet).await?;
        // `ctx rm <tenant>` acts on its positional, not on the invocation's
        // tenant: the operator lookup must not contact a different one.
        let acted_on = match &cli.command {
            Some(Command::Ctx {
                command: CtxCommand::Rm { tenant, .. },
            }) => Some(tenant.clone()),
            _ => None,
        };
        prepare_operator(acted_on).await?;
    }
    dispatch(cli.command, &crate::scripts::cli::LivePushSyncRuntime).await
}

pub(crate) async fn dispatch(
    command: Option<Command>,
    script_runtime: &impl crate::scripts::cli::PushSyncRuntime,
) -> Result<()> {
    match command {
        Some(Command::Agent {
            detach,
            idle_timeout,
        }) => run_agent(detach, idle_timeout).await,
        Some(Command::Login {
            timeout,
            password_stdin,
        }) => login(timeout, password_stdin).await,
        Some(Command::Logout) => logout().await,
        Some(Command::Stop) => stop().await,
        Some(Command::Status) => status().await,
        Some(Command::Session { command }) => session(command).await,
        Some(Command::Ctx { command }) => ctx(command).await,
        Some(Command::Settings { command }) => settings(command).await,
        Some(Command::Whoami {
            tenant,
            token,
            host,
            json,
            min_ttl,
            idm,
            scopes,
        }) => whoami(tenant, token, host, json, min_ttl, idm, scopes).await,
        Some(Command::Esv { command }) => crate::esv::cli::run(command).await,
        Some(Command::Managed { command }) => crate::managed::cli::run(command).await,
        Some(Command::Idm { command }) => crate::idmstore::cli::run(command).await,
        Some(Command::Sync { command }) => crate::mappings::cli::run(command).await,
        Some(Command::Logs { command }) => crate::logs::cli::run(command).await,
        Some(Command::Journey { command }) => crate::journey::cli::run(command).await,
        Some(Command::Role { command }) => crate::roles::cli::run(command).await,
        Some(Command::Promotion { command }) => crate::promotion::cli::run(command).await,
        Some(Command::Access { command }) => crate::access::cli::run(command).await,
        Some(Command::Policy { command }) => crate::policy::cli::run(command).await,
        Some(Command::JwtBearer { command }) => crate::jwtbearer::cli::run(command).await,
        Some(Command::Auth { options }) => crate::jwtbearer::cli::run_auth(options).await,
        Some(Command::Oauth { command }) => crate::oauth::cli::run(command).await,
        Some(Command::Saml { command }) => crate::saml::cli::run(command).await,
        Some(Command::Secretmap { command }) => crate::secretmap::cli::run(command).await,
        Some(Command::Workspace { command }) => crate::scripts::cli::run_workspace(command).await,
        Some(Command::Script { command }) => {
            crate::scripts::cli::run_with_runtime(command, script_runtime).await
        }
        None => unreachable!("dispatch handled at top level"),
    }
}

async fn prepare_operator(tenant_arg: Option<String>) -> Result<()> {
    let settings = config::Settings::load()?.unwrap_or_default();
    // Either the name is already established, or there is no terminal to
    // establish it on. Bail before doing any work: commands that need a name
    // resolve their own fallback, and this pre-flight runs ahead of *every*
    // tenant-auth command, so anything it does non-interactively is a cost an
    // AI agent pays on each invocation and never benefits from.
    let can_prompt = prompt_available();
    if operator_action(settings.operator.name.is_some(), can_prompt, None) == OperatorAction::Skip {
        return Ok(());
    }

    // Committed to prompting, so the service-account guess is worth fetching:
    // it is what pre-fills the default the user can accept with Enter.
    let project = ProjectConfig::load().ok().flatten();
    let tenant = project.as_ref().and_then(|project| {
        let name = resolve_tenant(tenant_arg, project).ok()?;
        project.tenants.iter().find(|tenant| tenant.name == name)
    });
    let resolved = operator::resolve(&settings, tenant, NetworkAccess::Allow).await;

    let guess = (resolved.source == NameSource::ServiceAccount).then_some(resolved.name.as_str());
    let action = operator_action(false, can_prompt, guess);
    let answer = match timed_blocking_prompt(move || prompt_for_operator_name(action)).await {
        Ok(Some(answer)) => answer,
        Ok(None) => return Ok(()),
        Err(error) => {
            tracing::warn!(%error, "operator prompt failed; using fallback for this run");
            return Ok(());
        }
    };
    if let Err(error) = operator::set_name(answer) {
        tracing::warn!(%error, "operator setting save failed; using fallback for this run");
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum OperatorAction {
    Skip,
    PromptWithDefault(String),
    PromptRequired,
}

fn operator_action(name_set: bool, can_prompt: bool, guess: Option<&str>) -> OperatorAction {
    if name_set || !can_prompt {
        return OperatorAction::Skip;
    }
    match guess.map(str::trim).filter(|guess| !guess.is_empty()) {
        Some(guess) => OperatorAction::PromptWithDefault(guess.to_string()),
        None => OperatorAction::PromptRequired,
    }
}

fn prompt_for_operator_name(action: OperatorAction) -> std::io::Result<Option<String>> {
    use std::io::Write;

    let (label, default) = match action {
        OperatorAction::Skip => return Ok(None),
        OperatorAction::PromptWithDefault(default) => {
            (format!("Operator name [{default}]: "), Some(default))
        }
        OperatorAction::PromptRequired => ("Operator name: ".to_string(), None),
    };

    // Read from the terminal device, not stdin. `timed_blocking_prompt`'s
    // timeout abandons the task but cannot cancel a thread parked in
    // `read_line`, so a `StdinLock` taken here would be held for the life of
    // the process — silently hanging every later stdin reader
    // (`--password-stdin`, the `inquire` pickers behind a bare `script pull`).
    // `prompt_available` has already proved /dev/tty opens.
    let mut tty = std::io::BufReader::new(std::fs::File::open("/dev/tty")?);
    loop {
        eprint!("{label}");
        std::io::stderr().flush()?;
        let mut input = String::new();
        if tty.read_line(&mut input)? == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        let answer = input.trim();
        if !answer.is_empty() {
            return Ok(Some(answer.to_string()));
        }
        // Empty input accepts an offered default; with nothing to fall back on
        // there is no answer yet, so ask again.
        match &default {
            Some(default) => return Ok(Some(default.clone())),
            None => eprintln!("Operator name cannot be empty."),
        }
    }
}

async fn session(command: SessionCommand) -> Result<()> {
    match command {
        SessionCommand::Login {
            timeout,
            password_stdin,
        } => login(timeout, password_stdin).await,
        SessionCommand::Logout => logout().await,
        SessionCommand::Stop => stop().await,
        SessionCommand::Status => status().await,
    }
}

const DEFAULT_AGENT_IDLE_TIMEOUT_SECS: u64 = 3600;

async fn settings(command: SettingsCommand) -> Result<()> {
    let mut settings = config::Settings::load()?.unwrap_or_default();
    match command {
        SettingsCommand::List => {
            let resolved = operator::resolve(&settings, None, NetworkAccess::Skip).await;
            print_table(
                &["KEY", "VALUE", "DEFAULTED"],
                &[
                    vec![
                        "operator.name".into(),
                        resolved.name,
                        yes_no(settings.operator.name.is_none()).into(),
                    ],
                    vec![
                        "operator.host".into(),
                        resolved.host,
                        yes_no(settings.operator.host.is_none()).into(),
                    ],
                    vec![
                        "agent-idle-timeout-secs".into(),
                        settings
                            .agent_idle_timeout_secs
                            .unwrap_or(DEFAULT_AGENT_IDLE_TIMEOUT_SECS)
                            .to_string(),
                        yes_no(settings.agent_idle_timeout_secs.is_none()).into(),
                    ],
                ],
            );
            Ok(())
        }
        SettingsCommand::Get { key } => {
            let resolved = operator::resolve(&settings, None, NetworkAccess::Skip).await;
            println!("{}", setting_value(&key, &settings, &resolved)?);
            Ok(())
        }
        SettingsCommand::Set { key, value } => {
            apply_setting(&mut settings, &key, &value)?;
            settings.save()?;
            let resolved = operator::resolve(&settings, None, NetworkAccess::Skip).await;
            println!("{key} = {}", setting_value(&key, &settings, &resolved)?);
            Ok(())
        }
    }
}

fn yes_no(value: bool) -> &'static str {
    if value { "yes" } else { "no" }
}

fn setting_value(
    key: &str,
    settings: &config::Settings,
    resolved: &ResolvedOperator,
) -> Result<String> {
    match key {
        "operator.name" => Ok(resolved.name.clone()),
        "operator.host" => Ok(resolved.host.clone()),
        "agent-idle-timeout-secs" => Ok(settings
            .agent_idle_timeout_secs
            .unwrap_or(DEFAULT_AGENT_IDLE_TIMEOUT_SECS)
            .to_string()),
        _ => Err(unknown_setting(key)),
    }
}

fn apply_setting(settings: &mut config::Settings, key: &str, value: &str) -> Result<()> {
    match key {
        "operator.name" => {
            settings.operator.name = Some(config::Operator::validated_name(value)?);
            Ok(())
        }
        "operator.host" => {
            settings.operator.host = Some(config::Operator::validated_host(value)?);
            Ok(())
        }
        "agent-idle-timeout-secs" => {
            settings.agent_idle_timeout_secs = Some(value.parse::<u64>().map_err(|error| {
                Error::Config(format!(
                    "agent-idle-timeout-secs must be an unsigned integer: {error}"
                ))
            })?);
            Ok(())
        }
        "encrypt_keys" | "encrypt-keys" => Err(Error::Config(
            "encrypt_keys cannot be changed with `aic settings set`; use the TUI Auth Settings \
             screen so the vault files are migrated safely"
                .into(),
        )),
        "version" => Err(Error::Config(
            "version is managed by aic and cannot be set".into(),
        )),
        _ => Err(unknown_setting(key)),
    }
}

fn unknown_setting(key: &str) -> Error {
    Error::Config(format!(
        "unknown setting '{key}'; expected operator.name, operator.host, or \
         agent-idle-timeout-secs"
    ))
}

/// Decide where to root the process, without touching it — the testable half
/// of [`bootstrap_project_root`].
///
/// `explicit` is `--project` or `$AIC_PROJECT`, whichever was given (`source`
/// names which, so the error says the thing the caller actually typed). It
/// stands in for the working directory, for callers that cannot set one: a
/// script in a sibling repo, an editor task, a CI step. Everything else behaves
/// as if the user had `cd`'d there, including the walk up to the project root
/// and the `workspace/<tenant>/` inference.
///
/// Returns the project root to chdir to, paired with the directory the search
/// started from (which the workspace-context inference needs). `Ok(None)` means
/// "no project here" — the ordinary case outside a project, left for the
/// individual commands to complain about. An `AIC_PROJECT` that names no
/// project is an **error**, not a fallback to the cwd: silently operating on a
/// different tenant than the caller asked for is the one outcome worse than
/// refusing.
fn resolve_project_root(
    explicit: Option<&std::ffi::OsStr>,
    source: &str,
    cwd: &Path,
) -> Result<Option<(PathBuf, PathBuf)>> {
    let Some(explicit) = explicit.filter(|v| !v.is_empty()) else {
        return Ok(Some(cwd.to_path_buf())
            .and_then(|cwd| config::find_project_root(&cwd).map(|root| (root, cwd))));
    };
    // Absolute, because it becomes the base relative path arguments resolve
    // against once the process has moved to the root.
    let start = cwd.join(explicit);
    if !start.is_dir() {
        return Err(Error::Config(format!(
            "{source}{} is not a directory",
            Path::new(explicit).display()
        )));
    }
    match config::find_project_root(&start) {
        Some(root) => Ok(Some((root, start))),
        None => Err(Error::Config(format!(
            "{source}{} is not inside a project: no .aic/ there or in any parent",
            Path::new(explicit).display()
        ))),
    }
}

/// Quote a value for a command line we are telling someone to run.
///
/// Tenant names are not restricted to a safe character set — `tenant_file_name`
/// maps the unsafe ones for paths rather than rejecting them — so a name with a
/// space produces a suggestion that runs as two arguments when pasted.
pub(crate) fn shell_quote(value: &str) -> String {
    if !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/'))
    {
        return value.to_string();
    }
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// Pull `--project <DIR>` (or `--project=<DIR>`) out of raw argv.
///
/// It cannot be read off the parsed [`Cli`], even though it is declared there:
/// [`bootstrap_project_root`] must chdir BEFORE clap parses, because
/// [`parse_with_defaults`] bakes the resolved tenant into every `--tenant`
/// default and resolving it reads the project's own config. So the flag is
/// declared on `Cli` for `--help` and for rejecting a misspelling, and its
/// value is taken from here.
///
/// `global = true` means the flag is also accepted after a subcommand, so the
/// whole of argv is scanned rather than just the leading options. A bare `--`
/// ends the scan: past it, `--project` is an operand belonging to a subcommand,
/// not this flag.
///
/// It deliberately does NOT model which other flags take values, so a literal
/// `--project` passed as some other option's value (`--message --project`)
/// would be picked up here. clap rejects a value that looks like a flag anyway,
/// so the invocation fails either way; the only cost is that the rooting error
/// arrives before clap's, which is the same ordering `AIC_PROJECT` already has.
fn project_flag(args: impl IntoIterator<Item = std::ffi::OsString>) -> Option<std::ffi::OsString> {
    let mut args = args.into_iter().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--" {
            return None;
        }
        let Some(text) = arg.to_str() else { continue };
        if let Some(value) = text.strip_prefix("--project=") {
            return Some(std::ffi::OsString::from(value));
        }
        if text == "--project" {
            // A missing value is clap's error to report, not ours: returning
            // None here lets parsing reach it and print the real diagnostic.
            return args.next();
        }
    }
    None
}

/// Did the caller ask for help or the version, rather than for work to be done?
///
/// Same argv scan and same `--` rule as [`project_flag`]; clap owns both `-h`
/// and `-V` globally, so no subcommand can mean something else by them.
fn wants_help_or_version(args: impl IntoIterator<Item = std::ffi::OsString>) -> bool {
    args.into_iter()
        .skip(1)
        .take_while(|arg| arg != "--")
        .any(|arg| matches!(arg.to_str(), Some("-h" | "--help" | "-V" | "--version")))
}

/// Locate the project root (the dir containing `.aic/`) by walking up from the
/// working directory — or from `$AIC_PROJECT`, for callers that cannot choose
/// their working directory — record any tenant/realm implied by a
/// `workspace/<tenant>/<realm>/` path, install its absolute paths as the
/// process default, then chdir to the root for relative user arguments and the
/// workspace.
pub fn bootstrap_project_root() -> Result<()> {
    let cwd = std::env::current_dir().map_err(|error| {
        Error::Config(format!("could not resolve the current directory: {error}"))
    })?;
    // Recorded before the chdir below, so printed paths can be shown relative
    // to where the operator actually is rather than to the project root.
    config::set_invocation_dir(cwd.clone());
    // The flag wins over the variable: an explicit argument is the more
    // specific statement of intent, and the one a reader of the command line
    // can see.
    let (explicit, source) = match project_flag(std::env::args_os()) {
        Some(flag) => (Some(flag), "--project "),
        None => (std::env::var_os("AIC_PROJECT"), "AIC_PROJECT="),
    };
    let resolved = match resolve_project_root(explicit.as_deref(), source, &cwd) {
        // `--help` is what you reach for when you have just got a flag wrong,
        // so it must print even when the flag it would explain is the broken
        // one. Rooting is still ATTEMPTED — a help page for a valid project
        // carries that project's `--tenant` default, which is most of why it is
        // worth reading — and only the failure is dropped.
        Err(_) if wants_help_or_version(std::env::args_os()) => {
            config::set_user_base(cwd.clone());
            config::set_project_root(cwd)?;
            return Ok(());
        }
        other => other?,
    };
    let Some((root, start)) = resolved else {
        config::set_user_base(cwd.clone());
        config::set_project_root(cwd)?;
        return Ok(());
    };
    let explicit = explicit
        .filter(|value| !value.is_empty())
        .map(|_| source.trim_end_matches([' ', '=']));
    // Relative path arguments resolve where the command behaves as if it
    // started (config::UserPath), not at the root it is about to enter.
    config::set_user_base(start.clone());
    config::set_workspace_context(choose_workspace_context(&root, &start, &cwd, explicit));
    config::set_project_root(root.clone())?;
    if explicit.is_some() {
        config::set_explicit_project_root(root.clone());
    }
    // Still load-bearing for relative user arguments and `workspace/` paths.
    std::env::set_current_dir(&root)
        .map_err(|e| Error::Config(format!("could not enter project {}: {e}", root.display())))?;
    Ok(())
}

/// Read the workspace context for this invocation, and record where from.
///
/// An explicit start (`--project` / `AIC_PROJECT`) inside `workspace/<T>/`
/// names its own tenant, and that wins. One that names only the project root
/// carries no tenant, so when the real cwd is inside the SAME project and in a
/// workspace, the cwd's context is used: the operator is standing in that
/// workspace and nothing on the command line says otherwise. Before this, the
/// cwd was discarded and the stored context silently took over. A cwd in a
/// different project is never consulted — context does not cross roots.
fn choose_workspace_context(
    root: &Path,
    start: &Path,
    cwd: &Path,
    explicit: Option<&'static str>,
) -> config::WorkspaceContext {
    let with_origin = |context: config::WorkspaceContext, origin| config::WorkspaceContext {
        origin: context.tenant.is_some().then_some(origin),
        ..context
    };
    let Some(label) = explicit else {
        return with_origin(
            config::detect_workspace_context(root, cwd),
            config::WorkspaceOrigin::Cwd,
        );
    };
    let from_start = config::detect_workspace_context(root, start);
    if from_start.tenant.is_none() && config::find_project_root(cwd).as_deref() == Some(root) {
        let from_cwd = config::detect_workspace_context(root, cwd);
        if from_cwd.tenant.is_some() {
            return with_origin(from_cwd, config::WorkspaceOrigin::Cwd);
        }
    }
    with_origin(from_start, config::WorkspaceOrigin::Explicit(label))
}

/// Parse argv, but first bake the resolved tenant in as the `default_value` of
/// every `--tenant` flag — so `-h` shows the concrete default that will be used
/// and an omitted flag adopts it. Call [`bootstrap_project_root`] first so the
/// workspace context + cwd are set. (Realm/kind are no longer flags — scripts
/// are addressed by `<namespace>/<name>`.)
pub fn parse_with_defaults() -> Cli {
    // In bearer mode the credential, not the workspace or stored context,
    // selects the tenant. An explicit --tenant can still assert the name.
    let implicit = if std::env::args_os()
        .skip(1)
        .take_while(|arg| arg != "--")
        .any(|arg| {
            arg.to_str()
                .is_some_and(|arg| arg == "--bearer-env" || arg.starts_with("--bearer-env="))
        }) {
        Ok(None)
    } else {
        implicit_at_parse()
    };
    let default = implicit.as_ref().ok().cloned().flatten().map(|r| r.tenant);
    let mut cmd = inject_tenant_default(Cli::command(), default.as_deref());
    let matches = cmd.get_matches_mut();
    let _ = INVOCATION_TENANT.set(capture_invocation(&cmd, &matches, implicit));
    match Cli::from_arg_matches(&matches) {
        Ok(mut cli) => {
            apply_no_prompt_env(&mut cli, std::env::var_os("AIC_NO_PROMPT").as_deref());
            cli
        }
        Err(e) => e.exit(),
    }
}

fn no_prompt_from_env(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_some_and(|value| value == "1")
}

fn apply_no_prompt_env(cli: &mut Cli, value: Option<&std::ffi::OsStr>) {
    cli.no_prompt |= no_prompt_from_env(value);
}

/// The tenant this invocation targets, settled once at parse time. Every
/// later resolution returns it, so the banner, the operator pre-flight and the
/// command itself cannot disagree — two resolutions could, if the stored
/// context or the config changed between them. Unset (tests and library
/// callers that build a [`Cli`] directly) means "resolve when asked".
static INVOCATION_TENANT: std::sync::OnceLock<InvocationTenant> = std::sync::OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq)]
struct InvocationTenant {
    /// `Err` when the implicit resolution could not read its inputs: kept,
    /// and returned to every command that needs the implicit tenant, rather
    /// than retried — a retry that succeeded later in the invocation would be
    /// a second, unannounced answer.
    resolution: std::result::Result<Option<TenantResolution>, String>,
    /// Whether the invoked command has a `--tenant` flag: the commands that
    /// announce their target.
    takes_tenant: bool,
}

/// The tenant this invocation settled on at parse time, with the reason in
/// the banner's words — or the error that stopped it settling. The TUI starts
/// here, so bare `aic` opens the tenant `aic ctx current` names from the same
/// directory, and fails where a CLI command would, rather than resolving a
/// second time. No capture (a test, a library caller) is `Ok(None)`.
pub fn invocation_tenant() -> std::result::Result<Option<(String, String)>, String> {
    let Some(captured) = INVOCATION_TENANT.get() else {
        return Ok(None);
    };
    Ok(captured.resolution.clone()?.map(|resolution| {
        let why = resolution.source.describe(&resolution.tenant);
        (resolution.tenant, why)
    }))
}

/// The implicit resolution the `--tenant` default is injected from.
fn implicit_at_parse() -> std::result::Result<Option<TenantResolution>, String> {
    let cfg = ProjectConfig::load().map_err(|error| error.to_string())?;
    implicit_tenant(
        cfg.as_ref(),
        &config::workspace_context(),
        config::read_current_context,
    )
    .map_err(|error| error.to_string())
}

/// Whether `arg` is a `--tenant` flag. A positional named `tenant` (`ctx use`,
/// `ctx rm`) names the tenant to act ON, not the one to act through, and must
/// get no default. clap still required the positional, but `ctx rm --help`
/// advertised `[default: <effective tenant>]`.
fn is_tenant_flag(arg: &clap::Arg) -> bool {
    arg.get_id() == "tenant" && arg.get_long() == Some("tenant")
}

/// `--tenant` carries an injected default everywhere, so a value reaching a
/// command proves nothing about who chose it. clap's `ValueSource` does: a
/// typed value becomes a [`TenantSource::Flag`] resolution, anything else is
/// the implicit one the default came from.
fn capture_invocation(
    cmd: &clap::Command,
    matches: &clap::ArgMatches,
    implicit: std::result::Result<Option<TenantResolution>, String>,
) -> InvocationTenant {
    let (mut cmd, mut level) = (cmd, matches);
    let (mut takes_tenant, mut typed) = (false, None);
    loop {
        if cmd.get_arguments().any(is_tenant_flag) {
            takes_tenant = true;
            if level.value_source("tenant") == Some(clap::parser::ValueSource::CommandLine) {
                typed = level
                    .try_get_one::<String>("tenant")
                    .ok()
                    .flatten()
                    .cloned();
            }
        }
        let Some((name, sub)) = level.subcommand() else {
            break;
        };
        let Some(next) = cmd.find_subcommand(name) else {
            break;
        };
        (cmd, level) = (next, sub);
    }
    let resolution = match typed {
        Some(tenant) => Ok(Some(TenantResolution {
            tenant,
            source: TenantSource::Flag,
            ignored_workspace: None,
        })),
        None => implicit,
    };
    InvocationTenant {
        resolution,
        takes_tenant,
    }
}

/// Whether this invocation's `--tenant` was typed rather than filled in from
/// the parse-time default. With no capture (a library caller) a passed tenant
/// counts as typed.
fn tenant_flag_typed() -> bool {
    INVOCATION_TENANT.get().is_none_or(|captured| {
        matches!(&captured.resolution, Ok(Some(resolution)) if resolution.source == TenantSource::Flag)
    })
}

/// Where the tenant a command targets came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TenantSource {
    Flag,
    /// A tenant a command names for itself (`ctx rm <tenant>`), differing from
    /// the invocation's.
    Given,
    Workspace(config::WorkspaceOrigin),
    StoredContext,
    DefaultTenant,
}

impl TenantSource {
    fn describe(&self, tenant: &str) -> String {
        match self {
            Self::Flag => "--tenant".to_string(),
            Self::Given => "named by this command".to_string(),
            Self::Workspace(config::WorkspaceOrigin::Cwd) => {
                format!("current directory is in workspace/{tenant}/")
            }
            Self::Workspace(config::WorkspaceOrigin::Explicit(label)) => {
                format!("{label} is in workspace/{tenant}/")
            }
            Self::StoredContext => "stored context, set by `aic ctx use`".to_string(),
            Self::DefaultTenant => "default_tenant in .aic/config.toml".to_string(),
        }
    }
}

/// The tenant a command targets, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TenantResolution {
    pub(crate) tenant: String,
    pub(crate) source: TenantSource,
    /// A `workspace/<name>/` directory that was NOT used because no tenant of
    /// that name is configured. Silence here is how a stale directory sent an
    /// operator to the stored context without a word.
    pub(crate) ignored_workspace: Option<String>,
}

impl TenantResolution {
    /// One stderr line naming the target, for commands that read or write a
    /// tenant. Printed before any outcome, no-ops included: a push that says
    /// "nothing to do" has still compared against some tenant.
    pub(crate) fn announce(&self) {
        eprintln!(
            "target tenant: {} ({})",
            self.tenant,
            self.source.describe(&self.tenant)
        );
        if let Some(name) = &self.ignored_workspace {
            eprintln!("  workspace/{name}/ ignored: no tenant named '{name}' in .aic/config.toml");
        }
    }
}

/// The tenant implied when `--tenant` is absent: a configured workspace-dir
/// tenant, else the stored context, else `default_tenant`. The one
/// implementation of that order — both the clap default and
/// [`resolve_tenant`] call it. `stored` is read only if it is reached.
fn implicit_tenant(
    cfg: Option<&ProjectConfig>,
    workspace: &config::WorkspaceContext,
    stored: impl FnOnce() -> Result<Option<String>>,
) -> Result<Option<TenantResolution>> {
    let configured = |name: &str| cfg.is_some_and(|cfg| cfg.tenants.iter().any(|t| t.name == name));
    let mut ignored_workspace = None;
    if let Some(name) = &workspace.tenant {
        if configured(name) {
            return Ok(Some(TenantResolution {
                tenant: name.clone(),
                source: TenantSource::Workspace(
                    workspace.origin.unwrap_or(config::WorkspaceOrigin::Cwd),
                ),
                ignored_workspace: None,
            }));
        }
        ignored_workspace = Some(name.clone());
    }
    let found = if let Some(stored) = stored()? {
        Some((stored, TenantSource::StoredContext))
    } else {
        cfg.filter(|cfg| !cfg.default_tenant.is_empty())
            .map(|cfg| (cfg.default_tenant.clone(), TenantSource::DefaultTenant))
    };
    Ok(found.map(|(tenant, source)| TenantResolution {
        tenant,
        source,
        ignored_workspace,
    }))
}

/// Recursively set `default_value` on every `--tenant` arg in the command tree.
fn inject_tenant_default(mut cmd: clap::Command, tenant: Option<&str>) -> clap::Command {
    // clap stores `default_value` as a `'static` borrow, so leak this
    // program-lifetime string (resolved once at startup) to satisfy it.
    if let Some(t) = tenant
        && cmd.get_arguments().any(is_tenant_flag)
    {
        let v: &'static str = Box::leak(t.to_string().into_boxed_str());
        cmd = cmd.mut_arg("tenant", |a| a.default_value(v));
    }
    let subs: Vec<String> = cmd
        .get_subcommands()
        .map(|s| s.get_name().to_string())
        .collect();
    for name in subs {
        cmd = cmd.mut_subcommand(&name, |s| inject_tenant_default(s, tenant));
    }
    cmd
}

async fn run_agent(detach: bool, idle_timeout: Option<u64>) -> Result<()> {
    if detach {
        // User asked us to spawn a detached child and exit. The spawn path
        // (agent::client::spawn_detached_agent) handles stdio redirection and
        // setsid; the child then re-enters this function with detach=false
        // and runs the loop.
        return spawn_detached_then_exit();
    }
    // Precedence: CLI flag > settings.toml > 3600s default. Settings is
    // best-effort — if it can't be read we just fall through to the default
    // rather than refusing to start.
    let from_settings = config::Settings::load()
        .ok()
        .flatten()
        .and_then(|s| s.agent_idle_timeout_secs);
    let opts = agent::daemon::DaemonOptions {
        idle_timeout_secs: idle_timeout.or(from_settings).unwrap_or(3600),
    };
    eprintln!("{}", agent::daemon::describe_paths());
    agent::daemon::run(opts).await
}

fn spawn_detached_then_exit() -> Result<()> {
    // Reuse the CLI's spawn path by going through connect_or_spawn — that
    // gives us the "wait for socket" handshake too.
    let rt =
        tokio::runtime::Runtime::new().map_err(|e| Error::Config(format!("tokio runtime: {e}")))?;
    rt.block_on(async {
        let _ = AgentClient::connect_or_spawn().await?;
        eprintln!(
            "agent running at {}",
            crate::config::display_path(&agent::socket_path())
        );
        Ok(())
    })
}

async fn login(timeout: Option<String>, password_stdin: bool) -> Result<()> {
    ensure_agent_unlocked(password_stdin).await?;
    if let Some(timeout) = timeout {
        let secs = parse_duration(&timeout).map_err(Error::Config)?;
        let client = AgentClient::connect(agent::socket_path()).await?;
        match client.send(&Request::SetIdleTimeout { secs }).await? {
            Response::Ok => {}
            Response::Error { message } => return Err(Error::Config(message)),
            other => return Err(Error::Config(format!("unexpected reply: {other:?}"))),
        }
    }
    print_status_block().await
}

fn warn_unsettled() {
    if let Some(warning) = auth::settle_after_unlock() {
        eprintln!("warning: {warning}");
    }
}

pub(crate) async fn ensure_agent_unlocked(password_stdin: bool) -> Result<()> {
    ensure_agent_unlocked_internal(password_stdin, true).await
}

async fn ensure_agent_unlocked_internal(password_stdin: bool, announce: bool) -> Result<()> {
    let client = AgentClient::connect_or_spawn().await?;
    match client.send(&Request::Status).await? {
        Response::Status(info) if info.unlocked => {
            warn_unsettled();
            return Ok(());
        }
        Response::Status(_) => {}
        Response::Error { message } => return Err(Error::Config(message)),
        other => return Err(Error::Config(format!("unexpected reply: {other:?}"))),
    }

    if ProjectConfig::load()?.is_none() {
        return Err(Error::Config(
            "no .aic/config.toml here — onboard a tenant in the TUI first".into(),
        ));
    }

    // Plain mode (user opted out of encryption): no DEK to derive, no
    // prompt. Just tell the agent to load keys.plain and exit.
    let plain_mode = matches!(
        config::Settings::load()?,
        Some(config::Settings {
            encrypt_keys: false,
            ..
        })
    );
    if plain_mode {
        if ProjectConfig::load_keys_plain()?.is_none() {
            return Err(Error::Config(
                "no .aic/keys.plain — onboard a tenant in the TUI first".into(),
            ));
        }
        auth::unlock_plain_agent().await?;
        if announce {
            eprintln!("unlocked (plain mode)");
        }
        return Ok(());
    }

    if ProjectConfig::load_keys_enc()?.is_none() {
        return Err(Error::Config(
            "no .aic/keys.enc — set up an auth factor in the TUI first".into(),
        ));
    }
    let wraps_file = WrapsFile::load()?.ok_or_else(|| {
        Error::Config("no .aic/wraps.toml — set up an auth factor in the TUI first".into())
    })?;

    let method = if password_stdin {
        if !wraps_file.has_password() {
            return Err(Error::Config("no password factor enrolled".into()));
        }
        MethodChoice::Password
    } else {
        ensure_prompt_available()?;
        pick_method(&wraps_file).await?
    };
    let dek = match method {
        MethodChoice::Password if password_stdin => unlock_with_password_stdin().await?,
        MethodChoice::Password => unlock_with_password_prompt().await?,
        MethodChoice::SecurityKey => unlock_with_security_key_prompt(&wraps_file).await?,
    };

    auth::put_dek_to_agent(&dek).await?;
    drop(dek);
    warn_unsettled();
    if announce {
        eprintln!("unlocked");
    }
    Ok(())
}

enum MethodChoice {
    Password,
    SecurityKey,
}

/// Pick an auth method based on what's enrolled. If only one *method* is
/// enrolled (password OR any number of security keys), use it without
/// prompting. If both are enrolled, ask. We don't list individual security
/// keys — the device tells us which credential matches when the user taps,
/// so it's fine to enumerate enrolled wraps internally and just present
/// "Security key" to the user.
async fn pick_method(wraps_file: &WrapsFile) -> Result<MethodChoice> {
    let has_password = wraps_file.has_password();
    let has_security_key = wraps_file.has_security_key();

    match (has_password, has_security_key) {
        (false, false) => Err(Error::Config(
            "no auth factors enrolled in wraps.toml".into(),
        )),
        (true, false) => Ok(MethodChoice::Password),
        (false, true) => Ok(MethodChoice::SecurityKey),
        (true, true) => {
            let line = timed_blocking_prompt(|| {
                eprintln!("Authentication methods:");
                eprintln!("  1) Master password");
                eprintln!("  2) Security key");
                eprint!("Choose [1]: ");
                use std::io::Write;
                std::io::stderr().flush()?;
                let mut line = String::new();
                std::io::stdin().read_line(&mut line)?;
                Ok(line)
            })
            .await?;
            match line.trim() {
                "" | "1" => Ok(MethodChoice::Password),
                "2" => Ok(MethodChoice::SecurityKey),
                other => Err(Error::Config(format!("invalid choice: {other}"))),
            }
        }
    }
}

async fn unlock_with_password_prompt() -> Result<Dek> {
    let password =
        timed_blocking_prompt(|| rpassword::prompt_password("Master password: ")).await?;
    Ok(auth::unlock_password(password).await?.dek)
}

async fn unlock_with_security_key_prompt(wraps_file: &WrapsFile) -> Result<Dek> {
    let pin = timed_blocking_prompt(|| rpassword::prompt_password("Security key PIN: ")).await?;
    eprintln!("{}", crate::vault::security_key::TAP_MESSAGE);
    Ok(auth::unlock_security_key(wraps_file.clone(), pin)
        .await?
        .dek)
}

async fn unlock_with_password_stdin() -> Result<Dek> {
    let password = read_password_line(std::io::stdin().lock())?;
    Ok(auth::unlock_password(password).await?.dek)
}

/// Read one non-empty secret line without trimming content beyond CR/LF.
/// Shared by explicit `--password-stdin` / `--secret-stdin` paths only.
pub(crate) fn read_password_line(mut reader: impl BufRead) -> Result<String> {
    let mut password = String::new();
    reader
        .read_line(&mut password)
        .map_err(|error| Error::Config(format!("read password from stdin: {error}")))?;
    if password.ends_with('\n') {
        password.pop();
        if password.ends_with('\r') {
            password.pop();
        }
    }
    if password.is_empty() {
        return Err(Error::Config("password from stdin cannot be empty".into()));
    }
    Ok(password)
}

fn should_prompt(no_prompt: bool, stdin_tty: bool, stderr_tty: bool, tty_openable: bool) -> bool {
    !no_prompt && stdin_tty && stderr_tty && tty_openable
}

pub(crate) fn prompt_available() -> bool {
    should_prompt(
        prompting_disabled(),
        std::io::stdin().is_terminal(),
        std::io::stderr().is_terminal(),
        std::fs::File::open("/dev/tty").is_ok(),
    )
}

/// Ask for confirmation of a destructive action, failing fast when prompting
/// is unavailable. Callers name the explicit flag that bypasses the prompt.
pub(crate) fn confirm_destructive(subject: &str, prompt: &str, escape_flag: &str) -> Result<bool> {
    use inquire::{Confirm, error::InquireError};

    if !prompt_available() {
        return Err(Error::Config(format!(
            "{subject} requires confirmation; pass {escape_flag} when no terminal is available"
        )));
    }
    match Confirm::new(prompt).with_default(false).prompt() {
        Ok(answer) => Ok(answer),
        Err(InquireError::OperationCanceled | InquireError::OperationInterrupted) => Ok(false),
        Err(InquireError::NotTTY) => Err(Error::Config(format!(
            "{subject} requires confirmation; pass {escape_flag} when no terminal is available"
        ))),
        Err(error) => Err(Error::Config(format!("confirm {subject}: {error}"))),
    }
}

/// Confirmation copy for a protected workspace pull. Backup bypass is an
/// independent permission, so the prompt must describe the recovery cover the
/// current invocation will actually provide.
pub(crate) fn protected_pull_prompt(reference: &str, skip_backup: bool) -> String {
    let recovery = if skip_backup {
        "No backup will be created because --force=backup was supplied."
    } else {
        "Original bytes will be backed up under .aic-sync/backups/."
    };
    format!("{reference} has local edits; overwrite them? {recovery}")
}

fn ensure_prompt_available() -> Result<()> {
    if prompt_available() {
        Ok(())
    } else {
        Err(Error::AuthRequired)
    }
}

async fn timed_blocking_prompt<T, F>(prompt: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> std::io::Result<T> + Send + 'static,
{
    let task = tokio::task::spawn_blocking(prompt);
    // The blocking read cannot be cancelled. On timeout the CLI returns an
    // error and exits, so leaving that worker blocked cannot stall the process.
    match tokio::time::timeout(Duration::from_secs(60), task).await {
        Ok(joined) => joined
            .map_err(|error| Error::Config(format!("prompt task: {error}")))?
            .map_err(|error| Error::Config(format!("read prompt: {error}"))),
        Err(_) => Err(Error::AuthRequired),
    }
}

async fn logout() -> Result<()> {
    let client = AgentClient::connect_or_spawn().await?;
    match client.send(&Request::Lock).await? {
        Response::Ok => {
            println!("locked");
            Ok(())
        }
        Response::Error { message } => Err(Error::Config(message)),
        other => Err(Error::Config(format!("unexpected reply: {other:?}"))),
    }
}

async fn stop() -> Result<()> {
    let sock = agent::socket_path();
    if !sock.exists() {
        println!("no agent running");
        return Ok(());
    }
    let client = match AgentClient::connect(&sock).await {
        Ok(c) => c,
        Err(_) => {
            // Socket left behind by a crashed agent — nothing to stop.
            let _ = std::fs::remove_file(&sock);
            println!("no agent running (removed stale socket)");
            return Ok(());
        }
    };
    match client.send(&Request::Shutdown).await {
        Ok(Response::Ok) => {
            println!("agent stopping");
            Ok(())
        }
        Ok(Response::Error { message }) => Err(Error::Config(message)),
        // Everything else means the daemon would not take the request — a
        // protocol version it does not share, a reply this build cannot parse,
        // a socket that closed mid-exchange. `stop` is the documented remedy
        // for exactly those, so it must not be the one command that needs a
        // working conversation to run; otherwise the advice is circular and the
        // operator is told to run the thing that just failed.
        Ok(other) => signal_stop(&sock, &format!("unexpected reply: {other:?}")),
        Err(e) => signal_stop(&sock, &e.to_string()),
    }
}

/// Stop the daemon without talking to it: SIGTERM the pid it recorded, then
/// clear the socket. Falls back to reporting `reason` if there is no pid to
/// signal, because a stale socket with no live owner is not a failure to stop.
fn signal_stop(sock: &std::path::Path, reason: &str) -> Result<()> {
    let pid = read_pid_or_zero();
    if pid == 0 {
        let _ = std::fs::remove_file(sock);
        return Err(Error::Config(format!(
            "agent did not accept a shutdown request ({reason}), and {} names no \
             pid to signal; remove {} by hand if it persists",
            agent::pid_path().display(),
            sock.display()
        )));
    }

    // SAFETY: `kill` with a signal number is a plain libc call; an exited pid
    // yields ESRCH rather than any action on this process.
    let sent = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
    if sent != 0 {
        let _ = std::fs::remove_file(sock);
        println!("no agent running (pid {pid} is gone; removed stale socket)");
        return Ok(());
    }

    println!("agent stopping (pid {pid} signalled: {reason})");
    Ok(())
}

async fn status() -> Result<()> {
    let sock = agent::socket_path();
    // The socket file can linger after a crash — only a successful connect
    // proves an agent is listening.
    if !sock.exists() || AgentClient::connect(&sock).await.is_err() {
        println!("agent: not running (start it with `aic session login`)");
        if let Some(cur) = config::read_current_context()? {
            println!("context: {cur}");
        }
        return Ok(());
    }
    print_status_block().await
}

async fn print_status_block() -> Result<()> {
    let client = AgentClient::connect(agent::socket_path()).await?;
    let resp = client.send(&Request::Status).await?;
    let info = match resp {
        Response::Status(s) => s,
        Response::Error { message } => return Err(Error::Config(message)),
        other => return Err(Error::Config(format!("unexpected reply: {other:?}"))),
    };

    let now = chrono::Utc::now().timestamp();
    println!("agent:    running (pid {})", read_pid_or_zero());
    println!("project:  {}", info.project_dir);
    println!("unlocked: {}", info.unlocked);
    if info.unlocked {
        println!(
            "idle:     {} remaining of {}",
            format_duration(info.idle_remaining_secs),
            format_duration(info.idle_timeout_secs)
        );
    }
    if let Some(cur) = config::read_current_context()? {
        println!("context:  {cur}");
    } else {
        println!("context:  <none>");
    }
    if !info.tenants.is_empty() {
        println!("tenants:  {}", info.tenants.join(", "));
    }
    for t in &info.cached_tokens {
        println!("{}", cached_token_line(&t.tenant, t.expires_at, now));
    }
    Ok(())
}

fn read_pid_or_zero() -> u32 {
    std::fs::read_to_string(agent::pid_path())
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0)
}

async fn ctx(cmd: CtxCommand) -> Result<()> {
    let cfg =
        ProjectConfig::load()?.ok_or_else(|| Error::Config("no .aic/config.toml here".into()))?;
    let current = config::read_current_context()?;
    match cmd {
        CtxCommand::List { json, domains } => {
            let effective = resolve_tenant_from(None, &cfg, || Ok(current.clone()))?
                .map(|resolution| resolution.tenant);
            let mut read = Vec::new();
            for tenant in &cfg.tenants {
                read.push(if domains {
                    Some(identity::custom_domains(&tenant.name).await)
                } else {
                    None
                });
            }
            if json {
                let rows = cfg
                    .tenants
                    .iter()
                    .zip(&read)
                    .map(|(tenant, domains)| CtxTenantOutput {
                        current: Some(&tenant.name) == current.as_ref(),
                        effective: Some(&tenant.name) == effective.as_ref(),
                        name: tenant.name.clone(),
                        theme: tenant.theme.label().to_string(),
                        base_url: tenant.base_url.clone(),
                        custom_domains: domains.as_ref().map(|domains| match domains {
                            identity::Domains::Listed(listed) => serde_json::json!(listed),
                            other => serde_json::json!({ "unreadable": other.describe() }),
                        }),
                    })
                    .collect::<Vec<_>>();
                print_json(&rows)?;
            } else {
                let rows = cfg
                    .tenants
                    .iter()
                    .zip(&read)
                    .map(|(tenant, domains)| {
                        let mark = |on: bool| if on { "*" } else { "" }.to_string();
                        let mut row = vec![
                            mark(Some(&tenant.name) == effective.as_ref()),
                            mark(Some(&tenant.name) == current.as_ref()),
                            tenant.name.clone(),
                            tenant.theme.label().to_string(),
                            tenant.base_url.clone(),
                        ];
                        row.extend(domains.as_ref().map(identity::Domains::cell));
                        row
                    })
                    .collect::<Vec<_>>();
                let mut headers = vec!["EFFECTIVE", "STORED", "NAME", "THEME", "BASE_URL"];
                if domains {
                    headers.push("CUSTOM_DOMAINS");
                }
                print_table(&headers, &rows);
            }
        }
        CtxCommand::Current { tenant } => {
            let Some(resolution) = resolve_tenant_from(tenant, &cfg, || Ok(current.clone()))?
            else {
                println!("<none>");
                return Ok(());
            };
            println!("{}", resolution.tenant);
            eprintln!("source: {}", resolution.source.describe(&resolution.tenant));
            if let Some(name) = &resolution.ignored_workspace {
                eprintln!(
                    "workspace/{name}/ ignored: no tenant named '{name}' in .aic/config.toml"
                );
            }
            if let Some(stored) = current
                .as_ref()
                .filter(|stored| **stored != resolution.tenant)
            {
                eprintln!("stored context: {stored} (not in effect here)");
            }
        }
        CtxCommand::Use { tenant } => {
            if !cfg.tenants.iter().any(|t| t.name == tenant) {
                return Err(Error::Config(format!(
                    "no tenant named '{tenant}' in config"
                )));
            }
            config::write_current_context(&tenant)?;
            println!("context switched to {tenant}");
        }
        CtxCommand::Rm { tenant, options } => {
            return crate::offboard::cli::run(tenant, options).await;
        }
        CtxCommand::Scopes { tenant, add } => {
            return crate::onboard::scopes::run(tenant, add).await;
        }
    }
    Ok(())
}

/// The life `whoami --token` guarantees its caller, in seconds.
///
/// AIC issues 898s tokens (`docs/api/00-auth.md`), so this is not a promise of
/// 840 fresh seconds — it is a promise of 840 REMAINING seconds, which costs a
/// mint only when the cached token is already about a minute old. Raising it to
/// 898 or beyond would mint on literally every call without ever handing out
/// more life, because a token is below its own issue TTL the instant it exists.
const SCRIPTED_TOKEN_MIN_TTL: u32 = 840;

/// Seconds from `now` until `expires_at`. Negative once that instant has passed.
/// `aic session status` and `aic whoami` both use this subtraction.
fn remaining_secs(expires_at: i64, now: i64) -> i64 {
    expires_at - now
}

/// The `aic session status` line for one cached token.
fn cached_token_line(tenant: &str, expires_at: i64, now: i64) -> String {
    let ttl = remaining_secs(expires_at, now);
    if ttl > 0 {
        format!("  token {tenant} → {ttl}s remaining")
    } else {
        format!("  token {tenant} → expired")
    }
}

/// The floor sent to the agent. An explicit `--min-ttl` replaces the 840s
/// `--token` floor, including a smaller one. Plain `whoami` sends none, so it
/// reports the cache instead of refreshing it.
fn token_floor(token_only: bool, min_ttl: Option<u32>) -> Result<Option<u32>> {
    let Some(secs) = min_ttl else {
        return Ok(token_only.then_some(SCRIPTED_TOKEN_MIN_TTL));
    };
    Ok(Some(secs))
}

fn operator_text(operator: &ResolvedOperator) -> String {
    match operator.source {
        NameSource::Placeholder => format!(
            "name not set on {} (run `aic settings set operator.name <name>`)",
            operator.host
        ),
        NameSource::Settings => format!("{} on {}", operator.name, operator.host),
        NameSource::ServiceAccount => format!(
            "{} on {} (guessed from service account)",
            operator.name, operator.host
        ),
    }
}

/// Machine form of `whoami`. `access_token` is omitted unless the caller passed
/// `--token`; the expiry fields are always present, so a script does not have
/// to decode the token to know when it dies.
#[derive(Debug, Serialize, PartialEq, Eq)]
struct WhoamiView {
    tenant: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    host: Option<String>,
    sa: String,
    operator: String,
    expires_at: i64,
    expires_in: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    access_token: Option<String>,
    /// Present when this token was minted for an explicit `--scope` list.
    /// These are the scopes the token response reported, which on 2026-11-14
    /// matched the list that was requested.
    #[serde(skip_serializing_if = "Option::is_none")]
    scopes: Option<Vec<String>>,
}

struct WhoamiFacts<'a> {
    tenant: &'a str,
    host: Option<&'a str>,
    sa: &'a str,
    operator: &'a ResolvedOperator,
    expires_at: i64,
    now: i64,
    access_token: Option<&'a str>,
    scopes: Option<&'a [String]>,
}

fn whoami_view(facts: WhoamiFacts<'_>) -> WhoamiView {
    WhoamiView {
        tenant: facts.tenant.to_string(),
        host: facts.host.map(str::to_string),
        sa: facts.sa.to_string(),
        operator: operator_text(facts.operator),
        expires_at: facts.expires_at,
        expires_in: remaining_secs(facts.expires_at, facts.now),
        access_token: facts.access_token.map(str::to_string),
        scopes: facts.scopes.map(|scopes| scopes.to_vec()),
    }
}

/// What `GET /openidm/info/login` and `GET /am/oauth2/realms/root/tokeninfo`
/// say about the service-account bearer. Ids and the echoed access token are
/// not fields of this view: a management diagnostic must not become a secret dump.
#[derive(Debug, Serialize, PartialEq, Eq)]
struct IdmCaller {
    component: String,
    roles: Vec<String>,
    scopes: Vec<String>,
    /// True only when the role list contains `internal/role/openidm-admin`.
    admin_role: bool,
    note: &'static str,
}

const IDM_ADMIN_ROLE: &str = "internal/role/openidm-admin";
const IDM_ADMIN_NOTE: &str = "A management scope is not the IDM admin role. \
     fr:idm:* does not grant openidm-admin.";

fn idm_caller_view(login: &serde_json::Value, tokeninfo: &serde_json::Value) -> Result<IdmCaller> {
    let component = login
        .pointer("/authorization/component")
        .and_then(serde_json::Value::as_str)
        .filter(|component| !component.is_empty())
        .ok_or_else(|| Error::Config("openidm/info/login has no authorization.component".into()))?
        .to_string();
    let roles_value = login
        .pointer("/authorization/roles")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| Error::Config("openidm/info/login has no authorization.roles".into()))?;
    let mut roles = Vec::with_capacity(roles_value.len());
    for role in roles_value {
        let Some(role) = role.as_str() else {
            return Err(Error::Config(
                "openidm/info/login authorization.roles has a non-string entry".into(),
            ));
        };
        roles.push(role.to_string());
    }
    let scopes = tokeninfo_scopes(tokeninfo)?;
    let admin_role = roles.iter().any(|role| role == IDM_ADMIN_ROLE);
    Ok(IdmCaller {
        component,
        roles,
        scopes,
        admin_role,
        note: IDM_ADMIN_NOTE,
    })
}

fn tokeninfo_scopes(tokeninfo: &serde_json::Value) -> Result<Vec<String>> {
    match tokeninfo.get("scope") {
        Some(serde_json::Value::Array(items)) => {
            let mut scopes = Vec::with_capacity(items.len());
            for scope in items {
                let Some(scope) = scope.as_str() else {
                    return Err(Error::Config(
                        "tokeninfo scope has a non-string entry".into(),
                    ));
                };
                scopes.push(scope.to_string());
            }
            Ok(scopes)
        }
        Some(serde_json::Value::String(text)) => {
            Ok(text.split_whitespace().map(str::to_string).collect())
        }
        Some(_) => Err(Error::Config(
            "tokeninfo scope is neither a list nor a string".into(),
        )),
        None => Err(Error::Config("tokeninfo has no scope".into())),
    }
}

fn render_idm_caller(view: &IdmCaller) -> String {
    let mut out = format!("component: {}\nroles:\n", view.component);
    for role in &view.roles {
        out.push_str(&format!("  {role}\n"));
    }
    out.push_str("scopes:\n");
    for scope in &view.scopes {
        out.push_str(&format!("  {scope}\n"));
    }
    let presence = if view.admin_role { "present" } else { "absent" };
    out.push_str(&format!("admin role: {presence}\n{IDM_ADMIN_NOTE}\n"));
    out
}

async fn load_idm_caller<F, Fut>(mut get: F) -> Result<IdmCaller>
where
    F: FnMut(&'static str) -> Fut,
    Fut: std::future::Future<Output = Result<serde_json::Value>>,
{
    let login = get("/openidm/info/login")
        .await
        .map_err(|error| idm_diagnostic_error("login lookup", error))?;
    let tokeninfo = get("/am/oauth2/realms/root/tokeninfo")
        .await
        .map_err(|error| idm_diagnostic_error("tokeninfo lookup", error))?;
    idm_caller_view(&login, &tokeninfo)
        .map_err(|error| idm_diagnostic_error("response parsing", error))
}

async fn whoami_idm(tenant: &str, json: bool) -> Result<()> {
    let view = load_idm_caller(|path| crate::aic::api::get(tenant, path)).await?;
    if json {
        print_json(&view)
    } else {
        print!("{}", render_idm_caller(&view));
        Ok(())
    }
}

/// Keep this credential-free diagnostic's errors independent of HTTP URLs and
/// response bodies, both of which can contain tenant identifiers or tokens.
fn idm_diagnostic_error(step: &str, error: Error) -> Error {
    match error {
        Error::Api { status: 401, .. } if ExternalSession::active() => error,
        Error::Api { status, .. } => {
            Error::Config(format!("whoami --idm failed during {step} (HTTP {status})"))
        }
        _ => Error::Config(format!("whoami --idm failed during {step}")),
    }
}

async fn whoami(
    tenant_arg: Option<String>,
    token_only: bool,
    host_arg: Option<String>,
    json: bool,
    min_ttl: Option<u32>,
    idm: bool,
    scopes: Vec<String>,
) -> Result<()> {
    if idm && ExternalSession::active() {
        return whoami_idm(&tenant_for(tenant_arg)?, json).await;
    }
    if idm && (token_only || min_ttl.is_some()) {
        return Err(Error::Config(
            "whoami --idm prints no token and does not take --token or --min-ttl".into(),
        ));
    }
    // Before any mint: a floor the tenant cannot satisfy must not touch the agent.
    // `--scope` mints a one-off token, so it has no cache floor.
    let min_ttl_secs = if idm || !scopes.is_empty() {
        None
    } else {
        token_floor(token_only, min_ttl)?
    };
    let cfg =
        ProjectConfig::load()?.ok_or_else(|| Error::Config("no .aic/config.toml here".into()))?;
    let contexts: Vec<(&str, &str)> = cfg
        .tenants
        .iter()
        .map(|config| (config.name.as_str(), config.base_url.as_str()))
        .collect();
    // Without `--tenant` the URL chooses the context, so the token is minted
    // for the tenant the request goes to. A host no context's base URL names
    // (a custom domain) falls through to the current context's check below.
    // `tenant_arg` arrives holding the parse-time default, so ask whether the
    // flag was actually typed.
    let tenant_arg = match host_arg.as_deref() {
        Some(requested) if !tenant_flag_typed() => identity::context_for_host(&contexts, requested)
            .map(str::to_string)
            .or(tenant_arg),
        _ => tenant_arg,
    };
    let tenant = resolve_tenant(tenant_arg, &cfg)?;
    let settings = config::Settings::load()?.unwrap_or_default();
    let tenant_config = cfg
        .tenants
        .iter()
        .find(|candidate| candidate.name == tenant);
    // Checked before anything is minted, so a refusal never prints a token.
    if let Some(requested) = host_arg.as_deref() {
        let base_url = tenant_config.map_or("", |config| config.base_url.as_str());
        let result = identity::check_host(&tenant, base_url, requested, &contexts, || {
            identity::custom_domains(&tenant)
        })
        .await;
        if idm {
            result.map_err(|error| idm_diagnostic_error("host validation", error))?;
        } else {
            result?;
        }
    }
    if idm {
        return whoami_idm(&tenant, json).await;
    }
    if !scopes.is_empty() {
        let configured = tenant_config.ok_or_else(|| {
            Error::Config(format!("no tenant named {tenant:?} in .aic/config.toml"))
        })?;
        crate::aic::auth::downscoped_tenant(configured, &scopes)?;
    }
    let operator = operator::resolve(&settings, tenant_config, NetworkAccess::Skip).await;

    let client = AgentClient::connect_or_spawn().await?;
    match client
        .send(&Request::GetToken {
            tenant: tenant.clone(),
            // `--token` hands the bearer to another process, which then holds it
            // for as long as it likes; the daemon's own 60s floor is far too
            // short for that. `--min-ttl` replaces that 840s floor. Plain
            // `whoami` sends no floor on purpose — its job is to REPORT the
            // cache, and a refresh would make its `expires:` line say the same
            // thing every time.
            min_ttl_secs,
            scopes: (!scopes.is_empty()).then_some(scopes),
        })
        .await?
    {
        Response::Token {
            access_token,
            expires_at,
            scopes: issued,
        } => {
            let now = chrono::Utc::now().timestamp();
            if let Some(floor) = min_ttl_secs {
                let remaining = remaining_secs(expires_at, now);
                if remaining < i64::from(floor) {
                    return Err(Error::Auth(format!(
                        "agent returned a token with {remaining}s remaining for the \
                         requested {floor}s floor. A floor at the token's full \
                         issued lifetime can fall short by the time the CLI checks \
                         it; choose a slightly lower floor to accommodate elapsed \
                         time. If the agent predates this check, run `aic session \
                         stop` and retry"
                    )));
                }
            }
            // The service account is worth printing even though it's local
            // config: it's the `iss`/`sub` of the assertion that minted this
            // token, so it names which of several same-titled accounts in the
            // console this tenant actually authenticates as.
            let sa = cfg
                .tenants
                .iter()
                .find(|candidate| candidate.name == tenant)
                .and_then(|candidate| candidate.sa_id.as_deref())
                .unwrap_or("(none — log-only tenant)");
            if json {
                let host = tenant_config.map(|config| identity::host(&config.base_url));
                let view = whoami_view(WhoamiFacts {
                    tenant: &tenant,
                    host,
                    sa,
                    operator: &operator,
                    expires_at,
                    now,
                    access_token: token_only.then_some(access_token.as_str()),
                    scopes: issued.as_deref(),
                });
                print_json(&view)?;
            } else if token_only {
                println!("{access_token}");
            } else {
                println!("tenant:  {tenant}");
                if let Some(tenant_config) = tenant_config {
                    println!("host:    {}", identity::host(&tenant_config.base_url));
                }
                println!(
                    "domains: {}",
                    identity::custom_domains(&tenant).await.describe()
                );
                println!("sa:      {sa}");
                println!("operator: {}", operator_text(&operator));
                if let Some(issued) = &issued {
                    println!("scopes:  {}", issued.join(" "));
                }
                let ttl = remaining_secs(expires_at, now);
                println!("expires: in {ttl}s (unix {expires_at})");
                println!("token:   {}", redact(&access_token));
            }
            Ok(())
        }
        Response::Locked => Err(Error::Auth("agent locked; run `aic session login`".into())),
        Response::Error { message } => Err(Error::Auth(message)),
        other => Err(Error::Config(format!("unexpected reply: {other:?}"))),
    }
}

/// Resolve the tenant for a resource command (flag → current context →
/// default), loading the project config.
pub(crate) fn tenant_for(tenant_arg: Option<String>) -> Result<String> {
    if let Some(tenant) = ExternalSession::tenant(tenant_arg.as_deref()) {
        return tenant.map(|tenant| tenant.name);
    }
    let cfg =
        ProjectConfig::load()?.ok_or_else(|| Error::Config("no .aic/config.toml here".into()))?;
    resolve_tenant(tenant_arg, &cfg)
}

/// Validate a realm argument shared by realm-scoped resource commands.
pub(crate) fn realm_arg(feature: &str, realm: Option<String>) -> Result<String> {
    let realm = realm.unwrap_or_else(|| "alpha".to_string());
    if realm == "alpha" || realm == "bravo" {
        Ok(realm)
    } else {
        Err(Error::Config(format!(
            "invalid {feature} realm {realm:?}; use alpha or bravo"
        )))
    }
}

/// Resolve the tenant for a resource command and return the configured record.
pub(crate) fn tenant_config_for(tenant_arg: Option<String>) -> Result<crate::config::Tenant> {
    if let Some(tenant) = ExternalSession::tenant(tenant_arg.as_deref()) {
        return tenant;
    }
    let cfg =
        ProjectConfig::load()?.ok_or_else(|| Error::Config("no .aic/config.toml here".into()))?;
    let name = resolve_tenant(tenant_arg, &cfg)?;
    cfg.tenants
        .into_iter()
        .find(|tenant| tenant.name == name)
        .ok_or_else(|| Error::Config(format!("no tenant named '{name}' in config")))
}

/// Permission to write to one tenant: either it is not production, or the
/// operator explicitly confirmed with `--yes`.
#[must_use]
pub(crate) struct WriteOk<'a> {
    pub(crate) tenant: &'a str,
    /// Forwarded to the API layer, which applies its own production gate.
    pub(crate) confirmed_prod: bool,
}

/// The production decision itself, with the tenant's theme already resolved.
///
/// Split out from [`ensure_prod_confirmed`] so callers can exercise the real
/// gate in a unit test — the wrapper reads `.aic/config.toml`, which a test
/// has no business needing. A test that re-implements this rule instead cannot
/// fail when a caller stops applying it, and "caller stopped applying it" is
/// precisely the defect class here: `aic ctx rm` performed this check and then
/// dropped the `WriteOk` on the floor for a whole release.
pub(crate) fn prod_write_ok(
    theme: crate::config::TenantTheme,
    tenant: &str,
    yes: bool,
) -> Result<WriteOk<'_>> {
    if theme == crate::config::TenantTheme::Production && !yes {
        return Err(Error::Config(
            "tenant is production — re-run with --yes to confirm the write".into(),
        ));
    }
    Ok(WriteOk {
        tenant,
        confirmed_prod: yes,
    })
}

/// Refuse an unconfirmed production write before any tenant fetch occurs.
pub(crate) fn ensure_prod_confirmed(tenant: &str, yes: bool) -> Result<WriteOk<'_>> {
    let theme = tenant_config_for(Some(tenant.to_string()))?.theme;
    prod_write_ok(theme, tenant, yes)
}

/// Turn the agent's prod-confirm refusal into an actionable CLI message.
pub(crate) fn prod_hint<T>(r: Result<T>) -> Result<T> {
    match r {
        Err(Error::ProdConfirmRequired) => Err(Error::Config(
            "tenant is production — re-run with --yes to confirm the write".into(),
        )),
        other => other,
    }
}

pub(crate) fn print_json<T: serde::Serialize>(value: &T) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

pub(crate) fn print_table(headers: &[&str], rows: &[Vec<String>]) {
    println!("{}", render_table(headers, rows));
}

fn render_table(headers: &[&str], rows: &[Vec<String>]) -> String {
    let mut widths = headers
        .iter()
        .map(|header| header.chars().count())
        .collect::<Vec<_>>();
    for row in rows {
        for (idx, width) in widths.iter_mut().enumerate() {
            let cell_width = row.get(idx).map(|cell| cell.chars().count()).unwrap_or(0);
            *width = (*width).max(cell_width);
        }
    }

    let mut out = String::new();
    out.push_str(&render_table_line(
        &headers
            .iter()
            .map(|header| header.to_string())
            .collect::<Vec<_>>(),
        &widths,
    ));
    for row in rows {
        out.push('\n');
        out.push_str(&render_table_line(row, &widths));
    }
    out
}

fn render_table_line(cells: &[String], widths: &[usize]) -> String {
    let mut out = String::new();
    for idx in 0..widths.len() {
        if idx > 0 {
            out.push_str("  ");
        }
        let cell = cells.get(idx).map(String::as_str).unwrap_or("");
        if idx + 1 == widths.len() {
            out.push_str(cell);
        } else {
            out.push_str(&format!("{cell:<width$}", width = widths[idx]));
        }
    }
    out
}

/// String field of a JSON object as a table cell: newlines collapsed to
/// spaces, missing/non-string rendered as `-`.
pub(crate) fn json_str_cell(value: &serde_json::Value, key: &str) -> String {
    value
        .get(key)
        .and_then(serde_json::Value::as_str)
        .unwrap_or("-")
        .replace('\n', " ")
}

/// Bool field of a JSON object as a table cell; missing/non-bool renders `-`.
pub(crate) fn json_bool_cell(value: &serde_json::Value, key: &str) -> String {
    value
        .get(key)
        .and_then(serde_json::Value::as_bool)
        .map(|value| value.to_string())
        .unwrap_or_else(|| "-".to_string())
}

/// Collapse newlines and truncate to `max` display chars with an ellipsis.
pub(crate) fn clip(value: &str, max: usize) -> String {
    let value = value.replace('\n', " ");
    if value.chars().count() <= max {
        return value;
    }
    let mut out = value
        .chars()
        .take(max.saturating_sub(3))
        .collect::<String>();
    out.push_str("...");
    out
}

#[derive(Serialize)]
struct CtxTenantOutput {
    /// The stored context (`aic ctx use`). Kept under its old name for
    /// existing consumers; it is not necessarily the tenant commands target.
    current: bool,
    /// The tenant a command run here without `--tenant` targets.
    effective: bool,
    name: String,
    theme: String,
    base_url: String,
    /// Only with `--domains`: the list, or `{"unreadable": reason}`.
    #[serde(skip_serializing_if = "Option::is_none")]
    custom_domains: Option<serde_json::Value>,
}

/// Resolve a tenant name from a CLI flag, falling back to a configured
/// workspace directory, the on-disk current context, then the config's
/// default tenant. Errors if none is set.
fn resolve_tenant(arg: Option<String>, cfg: &ProjectConfig) -> Result<String> {
    resolve_tenant_with_source(arg, cfg).map(|resolution| resolution.tenant)
}

fn resolve_tenant_with_source(
    arg: Option<String>,
    cfg: &ProjectConfig,
) -> Result<TenantResolution> {
    resolve_tenant_from(arg, cfg, config::read_current_context)?.ok_or_else(|| {
        Error::Config("no current context — run `aic ctx use <tenant>` first".into())
    })
}

fn resolve_tenant_from(
    arg: Option<String>,
    cfg: &ProjectConfig,
    stored: impl FnOnce() -> Result<Option<String>>,
) -> Result<Option<TenantResolution>> {
    resolve_against(INVOCATION_TENANT.get(), arg, || {
        implicit_tenant(Some(cfg), &config::workspace_context(), stored)
    })
}

/// The pure half of [`resolve_tenant_from`]: the invocation's resolution
/// wherever the caller agrees with it, so a source is never re-derived from a
/// value alone.
fn resolve_against(
    captured: Option<&InvocationTenant>,
    arg: Option<String>,
    now: impl FnOnce() -> Result<Option<TenantResolution>>,
) -> Result<Option<TenantResolution>> {
    let named = |tenant, source| {
        Some(TenantResolution {
            tenant,
            source,
            ignored_workspace: None,
        })
    };
    match (captured.map(|c| c.resolution.as_ref()), arg) {
        // Nothing captured: a caller that built its own `Cli` passed the
        // operator's flag, if anything.
        (None, Some(tenant)) => Ok(named(tenant, TenantSource::Flag)),
        (None, None) => now(),
        (Some(Err(error)), None) => Err(Error::Config(format!(
            "could not work out the target tenant: {error}"
        ))),
        (Some(Err(_)), Some(tenant)) => Ok(named(tenant, TenantSource::Given)),
        (Some(Ok(resolution)), None) => Ok(resolution.clone()),
        (Some(Ok(Some(resolution))), Some(tenant)) if resolution.tenant == tenant => {
            Ok(Some(resolution.clone()))
        }
        (Some(Ok(_)), Some(tenant)) => Ok(named(tenant, TenantSource::Given)),
    }
}

/// The banner [`run`] prints before any tenant work: the invocation's target,
/// for commands with a `--tenant` flag. `ctx` reports tenants as its output,
/// so it gets none.
fn invocation_banner(command: &Command) -> Option<&'static TenantResolution> {
    let captured = INVOCATION_TENANT.get()?;
    if !captured.takes_tenant || matches!(command, Command::Ctx { .. }) {
        return None;
    }
    captured.resolution.as_ref().ok()?.as_ref()
}

pub(crate) fn redact(token: &str) -> String {
    let n = token.len();
    if n <= 16 {
        return "*".repeat(n);
    }
    format!("{}…{}  ({} chars)", &token[..8], &token[n - 4..], n)
}

#[cfg(test)]
mod tests {
    /// Every path argument resolves against where the operator is, not the
    /// project root the process moved into (`config::user_path`). Walks the
    /// whole command tree and refuses any argument whose value is a plain
    /// `PathBuf`, except `--project` itself, which is resolved before the move.
    /// The `--project` hit is the positive control: it proves the walk can see a
    /// `PathBuf` at all, so an empty violation list is not a blind walk.
    #[test]
    fn every_path_argument_resolves_against_the_start_directory() {
        use clap::CommandFactory;
        use std::path::PathBuf;

        fn walk(cmd: &clap::Command, trail: &str, plain: &mut Vec<String>, user: &mut usize) {
            let trail = format!("{trail} {}", cmd.get_name());
            for arg in cmd.get_arguments() {
                let ty = arg.get_value_parser().type_id();
                if ty == std::any::TypeId::of::<PathBuf>() {
                    plain.push(format!("{trail} --{}", arg.get_id()));
                } else if ty == std::any::TypeId::of::<crate::config::UserPath>() {
                    *user += 1;
                }
            }
            for sub in cmd.get_subcommands() {
                walk(sub, &trail, plain, user);
            }
        }

        let (mut plain, mut user) = (Vec::new(), 0);
        walk(&super::Cli::command(), "", &mut plain, &mut user);
        assert_eq!(plain, vec![" aic --project".to_string()]);
        assert!(user >= 20, "only {user} UserPath arguments found");
    }

    /// The base a path argument resolves against is the start directory that
    /// rooting chose, through a real clap parse: from the working directory, a
    /// relative `--project`, an absolute one, and `AIC_PROJECT` (which reaches
    /// the same resolver; only the error wording differs).
    #[test]
    fn a_path_argument_parses_against_the_start_directory_rooting_chose() {
        use clap::Parser;

        let root = project_tree();
        let nested = root.join("nested");
        let cases: [(&str, Option<PathBuf>, &str, PathBuf); 4] = [
            ("working directory", None, "--project ", nested.clone()),
            (
                "relative --project",
                Some("nested".into()),
                "--project ",
                root.clone(),
            ),
            (
                "absolute --project",
                Some(nested.clone()),
                "--project ",
                bare_dir(),
            ),
            (
                "AIC_PROJECT",
                Some(nested.clone()),
                "AIC_PROJECT=",
                bare_dir(),
            ),
        ];
        for (name, explicit, source, cwd) in cases {
            let (_, start) =
                resolve_project_root(explicit.as_deref().map(Path::as_os_str), source, &cwd)
                    .unwrap()
                    .unwrap();
            assert_eq!(start, nested, "{name}");
            crate::config::clear_user_base();
            crate::config::set_user_base(start.clone());
            for (typed, want) in [
                ("rel/x.json", nested.join("rel/x.json")),
                ("/abs/x.json", PathBuf::from("/abs/x.json")),
            ] {
                let cli = Cli::try_parse_from(["aic", "access", "get", "--out", typed]).unwrap();
                let Some(Command::Access {
                    command: crate::access::cli::AccessCommand::Get { out: Some(out), .. },
                }) = cli.command
                else {
                    panic!("{name}: not access get --out");
                };
                assert_eq!(out.into_path_buf(), want, "{name}: {typed}");
            }
        }
        crate::config::clear_user_base();
    }

    /// `--token`'s floor sits strictly between the daemon's own floor and what
    /// the tenant issues. Above the issue TTL it would mint on every call while
    /// handing out no more life; at or below the daemon's floor it would be a
    /// no-op and `--token` would go back to printing near-dead tokens.
    #[test]
    fn the_scripted_token_floor_is_between_the_internal_floor_and_the_issue_ttl() {
        let floor = i64::from(super::SCRIPTED_TOKEN_MIN_TTL);
        assert!(floor > crate::aic::auth::MIN_TTL_FOR_OUR_OWN_REQUEST);
        assert!(floor < crate::aic::auth::ISSUED_TOKEN_TTL);
    }

    #[test]
    fn remaining_life_is_the_same_subtraction_status_prints() {
        assert_eq!(super::remaining_secs(1_000, 900), 100);
        assert_eq!(super::remaining_secs(1_000, 1_000), 0);
        assert_eq!(super::remaining_secs(1_000, 1_050), -50);
        assert_eq!(
            super::cached_token_line("sandbox", 1_000, 900),
            "  token sandbox → 100s remaining"
        );
        assert_eq!(
            super::cached_token_line("sandbox", 1_000, 1_000),
            "  token sandbox → expired"
        );
        assert_eq!(
            super::cached_token_line("sandbox", 1_000, 1_050),
            "  token sandbox → expired"
        );
    }

    #[test]
    fn min_ttl_replaces_the_scripted_floor_and_is_checked_after_mint() {
        assert_eq!(super::token_floor(false, None).unwrap(), None);
        assert_eq!(
            super::token_floor(true, None).unwrap(),
            Some(super::SCRIPTED_TOKEN_MIN_TTL)
        );
        // A caller may ask for less than 840s; the flag replaces the floor.
        assert_eq!(super::token_floor(true, Some(30)).unwrap(), Some(30));
        assert_eq!(super::token_floor(false, Some(30)).unwrap(), Some(30));
        assert_eq!(super::token_floor(true, Some(899)).unwrap(), Some(899));
    }

    #[test]
    fn whoami_json_carries_expiry_and_the_token_only_when_asked() {
        let operator = crate::config::operator::ResolvedOperator {
            name: "ada".into(),
            host: "workstation".into(),
            source: crate::config::operator::NameSource::Settings,
        };
        let hidden = super::whoami_view(super::WhoamiFacts {
            tenant: "sandbox",
            host: Some("tenant.example.com"),
            sa: "sa-1",
            operator: &operator,
            expires_at: 1_700_000_100,
            now: 1_700_000_000,
            access_token: None,
            scopes: None,
        });
        let body = serde_json::to_value(&hidden).unwrap();
        assert!(body.get("access_token").is_none());
        assert_eq!(body["expires_at"], 1_700_000_100);
        assert_eq!(body["expires_in"], 100);
        assert_eq!(body["operator"], "ada on workstation");
        assert_eq!(body["host"], "tenant.example.com");

        let shown = super::whoami_view(super::WhoamiFacts {
            tenant: "sandbox",
            host: None,
            sa: "sa-1",
            operator: &operator,
            expires_at: 1_700_000_000,
            now: 1_700_000_050,
            access_token: Some("bearer-for-test"),
            scopes: None,
        });
        let body = serde_json::to_value(&shown).unwrap();
        assert_eq!(body["access_token"], "bearer-for-test");
        assert_eq!(body["expires_in"], -50);
        assert!(body.get("host").is_none());
        assert!(body.get("scopes").is_none());

        let narrowed_scopes = ["fr:am:*".to_string()];
        let narrowed = super::whoami_view(super::WhoamiFacts {
            tenant: "sandbox",
            host: None,
            sa: "sa-1",
            operator: &operator,
            expires_at: 1_700_000_100,
            now: 1_700_000_000,
            access_token: None,
            scopes: Some(&narrowed_scopes),
        });
        let body = serde_json::to_value(&narrowed).unwrap();
        assert!(body.get("access_token").is_none());
        assert_eq!(body["scopes"], serde_json::json!(["fr:am:*"]));
    }

    #[test]
    fn whoami_json_and_min_ttl_parse() {
        let cli = Cli::try_parse_from(["aic", "whoami", "--json", "--token", "--min-ttl", "120"])
            .unwrap();
        match cli.command {
            Some(Command::Whoami {
                json,
                token,
                min_ttl,
                host,
                tenant,
                idm,
                scopes,
            }) => {
                assert!(json && token);
                assert!(!idm);
                assert!(scopes.is_empty());
                assert_eq!(min_ttl, Some(120));
                assert!(host.is_none() && tenant.is_none());
            }
            other => panic!("expected whoami, got {other:?}"),
        }
    }

    #[test]
    fn whoami_idm_refuses_to_combine_with_a_token_print() {
        let error = Cli::try_parse_from(["aic", "whoami", "--idm", "--token"]).unwrap_err();
        let text = error.to_string();
        assert!(text.contains("--idm") && text.contains("--token"), "{text}");
        let error = Cli::try_parse_from(["aic", "whoami", "--idm", "--min-ttl", "30"]).unwrap_err();
        assert!(error.to_string().contains("--min-ttl"));
        let error =
            Cli::try_parse_from(["aic", "whoami", "--scope", "fr:am:*", "--idm"]).unwrap_err();
        assert!(error.to_string().contains("--scope"), "{}", error);
        let scoped = Cli::try_parse_from([
            "aic", "whoami", "--token", "--scope", "fr:am:*", "--scope", "fr:idm:*",
        ])
        .unwrap();
        match scoped.command {
            Some(Command::Whoami { token, scopes, .. }) => {
                assert!(token);
                assert_eq!(scopes, ["fr:am:*", "fr:idm:*"]);
            }
            other => panic!("expected whoami, got {other:?}"),
        }
        let cli = Cli::try_parse_from(["aic", "whoami", "--idm", "--json"]).unwrap();
        assert!(matches!(
            cli.command,
            Some(Command::Whoami {
                idm: true,
                json: true,
                token: false,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn idm_diagnostic_error_return_hides_transport_details_and_api_bodies() {
        for (error, fail_second) in [
            (
                Error::Transport("https://synthetic.example/path bearer-marker-abc".into()),
                false,
            ),
            (
                Error::Api {
                    status: 503,
                    body: "https://synthetic.example/path bearer-marker-abc".into(),
                },
                true,
            ),
        ] {
            let mut calls = 0;
            let result = load_idm_caller(move |_| {
                calls += 1;
                let should_fail = !fail_second || calls == 2;
                let error = if should_fail {
                    Some(match error {
                        Error::Transport(ref message) => Error::Transport(message.clone()),
                        Error::Api { status, ref body } => Error::Api {
                            status,
                            body: body.clone(),
                        },
                        _ => unreachable!(),
                    })
                } else {
                    None
                };
                async move { error.map_or_else(|| Ok(serde_json::json!({})), Err) }
            })
            .await;
            let safe = result.unwrap_err().to_string();
            assert!(safe.contains(if fail_second {
                "tokeninfo lookup"
            } else {
                "login lookup"
            }));
            assert_eq!(safe.contains("HTTP 503"), fail_second);
            assert!(!safe.contains("synthetic.example"));
            assert!(!safe.contains("bearer-marker-abc"));
        }
    }

    #[test]
    fn idm_caller_view_names_the_component_and_drops_ids_and_the_token() {
        let login = serde_json::json!({
            "_id": "login-id-should-not-appear",
            "authenticationId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "authorization": {
                "component": "managed/svcacct",
                "id": "ffffffff-1111-2222-3333-444444444444",
                "roles": [
                    "internal/role/openidm-svcacct",
                    "internal/role/openidm-authorized"
                ]
            }
        });
        let tokeninfo = serde_json::json!({
            "access_token": "bearer-for-test",
            "sub": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "scope": ["fr:idm:*", "fr:am:*"]
        });
        let view = super::idm_caller_view(&login, &tokeninfo).unwrap();
        assert_eq!(view.component, "managed/svcacct");
        assert!(!view.admin_role);
        assert_eq!(view.scopes, ["fr:idm:*", "fr:am:*"]);
        let body = serde_json::to_string(&view).unwrap();
        let rendered = super::render_idm_caller(&view);
        for secret in [
            "bearer-for-test",
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "ffffffff-1111-2222-3333-444444444444",
            "login-id-should-not-appear",
        ] {
            assert!(!body.contains(secret), "{secret} leaked into json");
            assert!(!rendered.contains(secret), "{secret} leaked into text");
        }
        assert!(rendered.contains(
            "A management scope is not the IDM admin role. fr:idm:* does not grant openidm-admin."
        ));
        assert!(rendered.contains("admin role: absent"));

        let admin = serde_json::json!({
            "authorization": {
                "component": "internal/user",
                "roles": ["internal/role/openidm-admin"]
            }
        });
        let from_string = serde_json::json!({ "scope": "fr:idm:*  fr:am:*" });
        let view = super::idm_caller_view(&admin, &from_string).unwrap();
        assert!(view.admin_role);
        assert_eq!(view.scopes, ["fr:idm:*", "fr:am:*"]);
        assert!(super::render_idm_caller(&view).contains("admin role: present"));

        let missing = serde_json::json!({"authorization": {"roles": []}});
        assert!(super::idm_caller_view(&missing, &from_string).is_err());
        let bad_scope = serde_json::json!({"scope": 1});
        assert!(super::idm_caller_view(&login, &bad_scope).is_err());
    }

    use super::*;

    /// A throwaway tree with `.aic/` at its root, plus `nested/` beneath it.
    /// Returns the canonical root — `resolve_project_root` canonicalises, and
    /// on some systems `$TMPDIR` is itself a symlink.
    fn project_tree() -> PathBuf {
        let root = std::env::temp_dir().join(format!("aic-project-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".aic")).unwrap();
        std::fs::create_dir_all(root.join("nested")).unwrap();
        root.canonicalize().unwrap()
    }

    fn bare_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("aic-bare-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    fn workspace_dir(root: &Path, rel: &str) -> PathBuf {
        let dir = root.join(rel);
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn workspace_context_from_cwd_when_explicit_project_names_only_the_root() {
        let root = project_tree();
        let cwd = workspace_dir(&root, "workspace/dev/am/alpha");
        // The reported case: `--project <root>` from inside workspace/dev/.
        // The explicit start carries no tenant, so the cwd's is used.
        let context = choose_workspace_context(&root, &root, &cwd, Some("--project"));
        assert_eq!(context.tenant.as_deref(), Some("dev"));
        assert_eq!(context.namespace.as_deref(), Some("alpha"));
        assert_eq!(context.origin, Some(config::WorkspaceOrigin::Cwd));

        // No explicit start: the cwd, as before.
        let context = choose_workspace_context(&root, &cwd, &cwd, None);
        assert_eq!(context.tenant.as_deref(), Some("dev"));
        assert_eq!(context.origin, Some(config::WorkspaceOrigin::Cwd));
    }

    #[test]
    fn workspace_context_prefers_a_tenant_bearing_explicit_start_over_the_cwd() {
        let root = project_tree();
        let cwd = workspace_dir(&root, "workspace/dev");
        let start = workspace_dir(&root, "workspace/prod/idm/endpoint");
        let context = choose_workspace_context(&root, &start, &cwd, Some("AIC_PROJECT"));
        assert_eq!(context.tenant.as_deref(), Some("prod"));
        assert_eq!(context.namespace.as_deref(), Some("endpoint"));
        assert_eq!(
            context.origin,
            Some(config::WorkspaceOrigin::Explicit("AIC_PROJECT"))
        );
    }

    #[test]
    fn workspace_context_never_crosses_project_roots() {
        let root = project_tree();
        let other = project_tree();
        let cwd = workspace_dir(&other, "workspace/dev");
        let context = choose_workspace_context(&root, &root, &cwd, Some("--project"));
        assert_eq!(context.tenant, None);
        assert_eq!(context.origin, None);

        // Same root but the cwd is not in a workspace: nothing to infer.
        let context = choose_workspace_context(&root, &root, &root, Some("--project"));
        assert_eq!(context.tenant, None);
        assert_eq!(context.origin, None);
    }

    fn two_tenant_config() -> ProjectConfig {
        toml::from_str(
            r#"
project = "p"
default_tenant = "sandbox"
[[tenant]]
name = "sandbox"
base_url = "https://tenant.example.com"
theme = "sandbox"
scopes = []
[[tenant]]
name = "dev"
base_url = "https://tenant.example.com"
theme = "development"
scopes = []
"#,
        )
        .unwrap()
    }

    fn in_workspace(tenant: &str) -> config::WorkspaceContext {
        config::WorkspaceContext {
            tenant: Some(tenant.to_string()),
            namespace: None,
            origin: Some(config::WorkspaceOrigin::Cwd),
        }
    }

    fn captured(resolution: Option<TenantResolution>) -> InvocationTenant {
        InvocationTenant {
            resolution: Ok(resolution),
            takes_tenant: true,
        }
    }

    fn workspace_dev() -> TenantResolution {
        TenantResolution {
            tenant: "dev".into(),
            source: TenantSource::Workspace(config::WorkspaceOrigin::Cwd),
            ignored_workspace: None,
        }
    }

    fn no_fresh_resolution() -> Result<Option<TenantResolution>> {
        panic!("a captured invocation must not be resolved again")
    }

    #[test]
    fn a_caller_agreeing_with_the_invocation_keeps_its_source() {
        let inv = captured(Some(workspace_dev()));
        // The injected default reaches the command as `Some("dev")`; a
        // resolver that looked at the value alone would call it `--tenant`.
        for arg in [None, Some("dev".to_string())] {
            let resolution = resolve_against(Some(&inv), arg, no_fresh_resolution)
                .unwrap()
                .unwrap();
            assert_eq!(resolution, workspace_dev());
        }
        // A command choosing a different tenant is not the operator's flag.
        let other = resolve_against(Some(&inv), Some("sandbox".into()), no_fresh_resolution)
            .unwrap()
            .unwrap();
        assert_eq!(
            (other.tenant.as_str(), other.source),
            ("sandbox", TenantSource::Given)
        );
        // Nothing captured: resolve now, and a passed value is the flag.
        let fresh = resolve_against(None, None, || Ok(Some(workspace_dev())))
            .unwrap()
            .unwrap();
        assert_eq!(fresh, workspace_dev());
        let flag = resolve_against(None, Some("dev".into()), no_fresh_resolution)
            .unwrap()
            .unwrap();
        assert_eq!(flag.source, TenantSource::Flag);
        // A capture that failed keeps its error: no second read, which
        // could succeed with an answer nobody announced.
        let failed = InvocationTenant {
            resolution: Err("unreadable context".into()),
            takes_tenant: true,
        };
        let err = resolve_against(Some(&failed), None, no_fresh_resolution).unwrap_err();
        assert!(err.to_string().contains("unreadable context"), "{err}");
        let named = resolve_against(Some(&failed), Some("dev".into()), no_fresh_resolution)
            .unwrap()
            .unwrap();
        assert_eq!(named.source, TenantSource::Given);
    }

    #[test]
    fn tenant_source_falls_through_workspace_stored_and_default_in_order() {
        let cfg = two_tenant_config();
        let none = config::WorkspaceContext::default();

        let stored = implicit_tenant(Some(&cfg), &none, || Ok(Some("dev".into())))
            .unwrap()
            .unwrap();
        assert_eq!(
            (stored.tenant.as_str(), stored.source),
            ("dev", TenantSource::StoredContext)
        );

        let default = implicit_tenant(Some(&cfg), &none, || Ok(None))
            .unwrap()
            .unwrap();
        assert_eq!(
            (default.tenant.as_str(), default.source),
            ("sandbox", TenantSource::DefaultTenant)
        );

        // A configured workspace directory decides without the stored read.
        let workspace = implicit_tenant(Some(&cfg), &in_workspace("dev"), || {
            panic!("the stored context must not be read when the workspace decides")
        })
        .unwrap()
        .unwrap();
        assert_eq!(workspace, workspace_dev());

        // An unconfigured workspace directory is skipped — and said to be.
        let stale = in_workspace("gone");
        let resolution = implicit_tenant(Some(&cfg), &stale, || Ok(Some("dev".into())))
            .unwrap()
            .unwrap();
        assert_eq!(resolution.source, TenantSource::StoredContext);
        assert_eq!(resolution.ignored_workspace.as_deref(), Some("gone"));
    }

    #[test]
    fn capture_reads_the_typed_flag_from_real_matches() {
        let parse = |args: &[&str]| {
            let mut cmd = inject_tenant_default(Cli::command(), Some("dev"));
            let matches = cmd.try_get_matches_from_mut(args).unwrap();
            capture_invocation(&cmd, &matches, Ok(Some(workspace_dev())))
        };
        let defaulted = parse(&["aic", "script", "push", "endpoint/x"]);
        assert_eq!(defaulted, captured(Some(workspace_dev())));

        // Same value as the default: only the value source tells them apart.
        let typed = parse(&["aic", "script", "push", "endpoint/x", "--tenant", "dev"]);
        let resolution = typed.resolution.unwrap().unwrap();
        assert_eq!(
            (resolution.tenant.as_str(), resolution.source),
            ("dev", TenantSource::Flag)
        );

        let ctx_current = parse(&["aic", "ctx", "current", "--tenant", "sandbox"]);
        assert_eq!(
            ctx_current.resolution.unwrap().unwrap().source,
            TenantSource::Flag
        );

        // A positional `tenant` names what to act on: no flag, no capture.
        let rm = parse(&["aic", "ctx", "rm", "sandbox"]);
        assert!(!rm.takes_tenant);
        assert_eq!(rm.resolution, Ok(Some(workspace_dev())));
    }

    #[test]
    fn a_positional_tenant_gets_no_injected_default() {
        let cmd = inject_tenant_default(Cli::command(), Some("dev"));
        let ctx = cmd.find_subcommand("ctx").unwrap();
        for verb in ["rm", "use"] {
            let tenant = ctx
                .find_subcommand(verb)
                .unwrap()
                .get_arguments()
                .find(|arg| arg.get_id() == "tenant")
                .unwrap();
            assert!(tenant.get_default_values().is_empty(), "ctx {verb}");
        }
        let current = ctx.find_subcommand("current").unwrap();
        assert!(
            current
                .get_arguments()
                .any(|arg| { is_tenant_flag(arg) && !arg.get_default_values().is_empty() })
        );
    }

    fn resolved(explicit: Option<&Path>, cwd: &Path) -> Result<Option<(PathBuf, PathBuf)>> {
        resolve_project_root(explicit.map(|p| p.as_os_str()), "AIC_PROJECT=", cwd)
    }

    fn flag(args: &[&str]) -> Option<String> {
        // argv[0] is the program name, which the scan skips.
        let argv = std::iter::once("aic".to_string())
            .chain(args.iter().map(|a| a.to_string()))
            .map(std::ffi::OsString::from);
        project_flag(argv).map(|v| v.to_string_lossy().into_owned())
    }

    #[test]
    fn the_project_flag_is_read_in_both_spellings() {
        assert_eq!(flag(&["--project", "/tmp/x"]).as_deref(), Some("/tmp/x"));
        assert_eq!(flag(&["--project=/tmp/x"]).as_deref(), Some("/tmp/x"));
    }

    #[test]
    fn the_project_flag_is_found_after_a_subcommand() {
        // It is `global = true`, so this is a real invocation and not a
        // curiosity: scanning only the leading options would miss it and the
        // command would silently run against the wrong project.
        assert_eq!(
            flag(&["esv", "list", "--project", "/tmp/x"]).as_deref(),
            Some("/tmp/x")
        );
        assert_eq!(
            flag(&["script", "sync", "--project=/tmp/x", "--dry-run"]).as_deref(),
            Some("/tmp/x")
        );
    }

    #[test]
    fn the_project_flag_is_not_confused_by_a_lookalike() {
        // Prefix and suffix neighbours must not match. `--project-dir` in
        // particular would otherwise be read as the flag plus a value.
        assert_eq!(flag(&["--project-dir", "/tmp/x"]), None);
        assert_eq!(flag(&["--no-project", "/tmp/x"]), None);
        assert_eq!(flag(&["--projects", "/tmp/x"]), None);
    }

    #[test]
    fn the_project_flag_stops_at_a_bare_double_dash() {
        // Past `--` it is an operand for a subcommand, not this flag.
        assert_eq!(flag(&["script", "--", "--project", "/tmp/x"]), None);
    }

    #[test]
    fn a_project_flag_with_no_value_is_left_for_clap_to_report() {
        // Returning None lets parsing continue and produce clap's own "a value
        // is required" diagnostic, instead of a rooting error about a directory
        // the user never named.
        assert_eq!(flag(&["--project"]), None);
    }

    #[test]
    fn the_project_flag_error_names_the_flag_and_the_variable_names_the_variable() {
        // The message has to quote the thing the caller actually typed.
        let missing = std::env::temp_dir().join(format!("aic-absent-{}", uuid::Uuid::new_v4()));
        let from_flag =
            resolve_project_root(Some(missing.as_os_str()), "--project ", &project_tree())
                .unwrap_err()
                .to_string();
        assert!(from_flag.contains("--project "), "unhelpful: {from_flag}");
        assert!(
            !from_flag.contains("AIC_PROJECT"),
            "misleading: {from_flag}"
        );

        let from_env = resolve_project_root(Some(missing.as_os_str()), "AIC_PROJECT=", &bare_dir())
            .unwrap_err()
            .to_string();
        assert!(from_env.contains("AIC_PROJECT="), "unhelpful: {from_env}");
    }

    #[test]
    fn help_and_version_survive_a_broken_project_flag() {
        fn wants(args: &[&str]) -> bool {
            let argv = std::iter::once("aic".to_string())
                .chain(args.iter().map(|a| a.to_string()))
                .map(std::ffi::OsString::from);
            wants_help_or_version(argv)
        }
        for args in [
            &["--help"][..],
            &["-h"][..],
            &["--version"][..],
            &["-V"][..],
            &["--project", "/nope", "--help"][..],
            &["esv", "list", "-h"][..],
        ] {
            assert!(wants(args), "help not detected in {args:?}");
        }
        // Real work, even where a lookalike appears.
        for args in [&["ctx", "list"][..], &["script", "--", "--help"][..]] {
            assert!(!wants(args), "help wrongly detected in {args:?}");
        }
    }

    #[test]
    fn the_help_names_every_environment_variable_the_binary_reads() {
        // `--project` and `--no-prompt` are both resolved outside clap, so a
        // flag's own annotation cannot document them and this block is the only
        // place the set appears. It went undiscovered for exactly that reason.
        for var in ["AIC_PROJECT", "AIC_NO_PROMPT", "AIC_EDIT_LOG"] {
            assert!(
                AFTER_HELP.contains(var),
                "`aic --help` never mentions {var}"
            );
        }
        let rendered = Cli::command().render_help().to_string();
        assert!(rendered.contains("--project"), "--project is not in --help");
        assert!(
            rendered.contains("AIC_PROJECT"),
            "AIC_PROJECT is not in --help"
        );
    }

    #[test]
    fn without_aic_project_the_cwd_is_walked_up_to_the_root() {
        let root = project_tree();
        let nested = root.join("nested");
        let (found, start) = resolved(None, &nested).unwrap().unwrap();
        assert_eq!(found, root);
        assert_eq!(
            start, nested,
            "the search start is what infers the workspace"
        );
    }

    #[test]
    fn without_aic_project_and_outside_a_project_there_is_nothing_to_root_at() {
        assert!(resolved(None, &bare_dir()).unwrap().is_none());
    }

    #[test]
    fn aic_project_stands_in_for_the_cwd_and_is_itself_walked_up() {
        let root = project_tree();
        let nested = root.join("nested");
        let elsewhere = bare_dir();
        let (found, start) = resolved(Some(&nested), &elsewhere).unwrap().unwrap();
        assert_eq!(found, root);
        assert_eq!(start, nested);
    }

    #[test]
    fn an_empty_aic_project_is_unset_not_the_current_directory() {
        // `AIC_PROJECT=` is how a shell spells "I did not set this".
        let root = project_tree();
        let (found, _) = resolved(Some(Path::new("")), &root).unwrap().unwrap();
        assert_eq!(found, root);
    }

    #[test]
    fn an_aic_project_that_is_not_a_directory_is_refused() {
        let missing = std::env::temp_dir().join(format!("aic-absent-{}", uuid::Uuid::new_v4()));
        let err = resolved(Some(&missing), &project_tree()).unwrap_err();
        assert!(
            err.to_string().contains("is not a directory"),
            "unhelpful error: {err}"
        );
    }

    #[test]
    fn an_aic_project_outside_a_project_is_an_error_not_a_fallback_to_the_cwd() {
        // The discriminating case: the cwd *is* a valid project, so a version
        // that quietly fell back to it would look like success — and would
        // operate on a tenant the caller never named.
        let cwd = project_tree();
        let err = resolved(Some(&bare_dir()), &cwd).unwrap_err();
        assert!(
            err.to_string().contains("not inside a project"),
            "unhelpful error: {err}"
        );
    }

    fn row(cells: &[&str]) -> Vec<String> {
        cells.iter().map(|c| c.to_string()).collect()
    }

    #[test]
    fn columns_pad_to_the_widest_cell_and_the_last_is_not_padded() {
        let out = render_table(
            &["ID", "LOADED"],
            &[row(&["esv-a", "true"]), row(&["esv-longer", "false"])],
        );
        assert_eq!(
            out,
            "ID          LOADED\n\
             esv-a       true\n\
             esv-longer  false"
        );
    }

    #[test]
    fn short_rows_render_missing_trailing_cells_as_blank() {
        let out = render_table(&["A", "B"], &[row(&["only-a"])]);
        assert_eq!(out, "A       B\nonly-a  ");
    }

    #[test]
    fn header_only_when_there_are_no_rows() {
        assert_eq!(render_table(&["ID", "NAME"], &[]), "ID  NAME");
    }

    #[test]
    fn clip_collapses_newlines_and_truncates_with_ellipsis() {
        assert_eq!(clip("one\ntwo", 20), "one two");
        assert_eq!(clip("abcdefghij", 8), "abcde...");
        assert_eq!(clip("abcdefghij", 10), "abcdefghij");
    }

    #[test]
    fn workspace_is_a_root_command() {
        let cli = Cli::try_parse_from(["aic", "workspace", "init"]).unwrap();

        assert!(matches!(
            cli.command,
            Some(Command::Workspace {
                command: crate::scripts::cli::WorkspaceCommand::Init { .. }
            })
        ));
    }

    #[test]
    fn workspace_update_accepts_dry_run_with_an_optional_tenant() {
        for tenant in [None, Some("preview-tenant")] {
            let mut args = vec!["aic", "workspace", "update", "--dry-run"];
            if let Some(tenant) = tenant {
                args.extend(["--tenant", tenant]);
            }
            let cli = Cli::try_parse_from(args).unwrap();
            let Some(Command::Workspace {
                command:
                    crate::scripts::cli::WorkspaceCommand::Update {
                        dry_run,
                        tenant: parsed,
                    },
            }) = cli.command
            else {
                panic!("expected workspace update");
            };
            assert!(dry_run);
            assert_eq!(parsed.as_deref(), tenant);
        }
        let cli = Cli::try_parse_from(["aic", "workspace", "update"]).unwrap();
        assert!(matches!(
            cli.command,
            Some(Command::Workspace {
                command: crate::scripts::cli::WorkspaceCommand::Update { dry_run: false, .. }
            })
        ));
    }

    #[test]
    fn script_workspace_is_no_longer_nested() {
        let result = Cli::try_parse_from(["aic", "script", "workspace", "init"]);

        assert!(result.is_err());
    }

    /// `docs/CLI.md` documents `logs search|sync|compact`, and released binaries
    /// are built without the `logs-store` feature that implements them. They
    /// must therefore still PARSE in a default build, so the caller gets a
    /// message naming the feature instead of `unrecognized subcommand`. Holds
    /// in both builds: with the feature these are the real commands, without it
    /// they are stubs that error at dispatch.
    #[test]
    fn log_store_commands_parse_even_when_the_feature_is_off() {
        for args in [
            vec!["aic", "logs", "search", "--contains", "boom"],
            vec!["aic", "logs", "sync"],
            vec!["aic", "logs", "compact"],
        ] {
            assert!(
                Cli::try_parse_from(&args).is_ok(),
                "{args:?} must be a known subcommand in every build"
            );
        }
    }

    #[test]
    fn session_groups_agent_lifecycle_commands() {
        let cli = Cli::try_parse_from(["aic", "session", "status"]).unwrap();

        assert!(matches!(
            cli.command,
            Some(Command::Session {
                command: SessionCommand::Status
            })
        ));
    }

    #[test]
    fn settings_command_forms_parse() {
        let list = Cli::try_parse_from(["aic", "settings", "list"]).unwrap();
        assert!(matches!(
            list.command,
            Some(Command::Settings {
                command: SettingsCommand::List
            })
        ));

        let set = Cli::try_parse_from(["aic", "settings", "set", "operator.name", "Dave"]).unwrap();
        assert!(matches!(
            set.command,
            Some(Command::Settings {
                command: SettingsCommand::Set { key, value }
            }) if key == "operator.name" && value == "Dave"
        ));
    }

    #[test]
    fn settings_set_refuses_the_vault_encryption_flag() {
        let mut settings = config::Settings::default();

        let error = apply_setting(&mut settings, "encrypt_keys", "true").unwrap_err();

        assert!(!settings.encrypt_keys);
        assert!(error.to_string().contains("TUI Auth Settings screen"));
    }

    #[test]
    fn legacy_login_alias_still_parses() {
        let cli = Cli::try_parse_from(["aic", "login"]).unwrap();

        assert!(matches!(
            cli.command,
            Some(Command::Login {
                timeout: None,
                password_stdin: false
            })
        ));
    }

    #[test]
    fn login_timeout_parses() {
        let cli = Cli::try_parse_from(["aic", "login", "--timeout", "1h20m"]).unwrap();

        assert!(matches!(
            cli.command,
            Some(Command::Login {
                timeout: Some(timeout),
                password_stdin: false
            }) if timeout == "1h20m"
        ));
    }

    #[test]
    fn ctx_rm_parses_explicit_purge_and_force_without_assuming_defaults() {
        let cli = Cli::try_parse_from([
            "aic",
            "ctx",
            "rm",
            "UAT",
            "--purge",
            "defaults",
            "--force",
            "--dry-run",
            "--json",
            "--yes",
        ])
        .unwrap();
        match cli.command {
            Some(Command::Ctx {
                command: CtxCommand::Rm { tenant, options },
            }) => {
                assert_eq!(tenant, "UAT");
                assert_eq!(
                    options.purge,
                    Some(crate::offboard::cli::PurgeSelector::Defaults)
                );
                assert!(options.force.operation());
                assert!(options.dry_run);
                assert!(options.json);
                assert!(options.yes);
            }
            other => panic!("expected ctx rm, got {other:?}"),
        }
    }

    #[test]
    fn ctx_rm_rejects_removed_delete_keys_spelling() {
        let error = Cli::try_parse_from(["aic", "ctx", "rm", "UAT", "--delete-keys"]).unwrap_err();
        assert!(error.to_string().contains("--delete-keys"));
    }

    #[test]
    fn no_prompt_parses_globally_and_survives_default_injection() {
        let cli = Cli::try_parse_from(["aic", "esv", "list", "--no-prompt"]).unwrap();
        assert!(cli.no_prompt);

        let command = inject_tenant_default(Cli::command(), Some("sandbox"));
        let matches = command
            .try_get_matches_from(["aic", "--no-prompt", "esv", "list"])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap();
        assert!(cli.no_prompt);
    }

    #[tokio::test]
    async fn trace_http_is_global_and_never_starts_the_tui() {
        let cli = Cli::try_parse_from(["aic", "sync", "queue", "--trace-http"]).unwrap();
        assert!(cli.trace_http);
        let cli = Cli::try_parse_from(["aic", "--trace-http"]).unwrap();
        assert!(!cli.starts_tui());
        let error = run(cli).await.unwrap_err();
        assert!(error.to_string().contains("needs a subcommand"), "{error}");
        let cli = Cli::try_parse_from(["aic", "agent", "--trace-http"]).unwrap();
        let error = run(cli).await.unwrap_err();
        assert!(error.to_string().contains("does not take it"), "{error}");
    }

    #[test]
    fn no_prompt_reads_the_environment() {
        use std::ffi::OsStr;

        let mut cli = Cli::try_parse_from(["aic", "status"]).unwrap();
        assert!(!cli.no_prompt);

        apply_no_prompt_env(&mut cli, Some(OsStr::new("1")));
        assert!(cli.no_prompt);
    }

    #[test]
    fn prompt_decision_requires_every_precondition() {
        assert!(should_prompt(false, true, true, true));
        assert!(!should_prompt(true, true, true, true));
        assert!(!should_prompt(false, false, true, true));
        assert!(!should_prompt(false, true, false, true));
        assert!(!should_prompt(false, true, true, false));
    }

    #[test]
    fn protected_pull_prompt_describes_the_selected_backup_policy() {
        let backed_up = protected_pull_prompt("oauth client example", false);
        assert!(backed_up.contains("will be backed up"));
        assert!(!backed_up.contains("no backup"));

        let skipped = protected_pull_prompt("oauth client example", true);
        let skipped_lower = skipped.to_lowercase();
        assert!(skipped.contains("--force=backup"));
        assert!(skipped_lower.contains("no backup will be created"));
        assert!(!skipped_lower.contains("will be backed up"));
    }

    #[test]
    fn repo_hygiene_has_no_feature_local_destructive_prompts() {
        fn rust_sources(dir: &Path) -> Vec<PathBuf> {
            let mut found = Vec::new();
            for entry in std::fs::read_dir(dir).expect("read source directory") {
                let path = entry.expect("read source entry").path();
                if path.is_dir() {
                    found.extend(rust_sources(&path));
                } else if path.extension().is_some_and(|extension| extension == "rs") {
                    found.push(path);
                }
            }
            found
        }

        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut offences = Vec::new();
        for path in rust_sources(&src) {
            let relative = path.strip_prefix(&src).expect("source below src root");
            if relative.starts_with("cli") || relative.starts_with("tui") {
                continue;
            }
            for (line, source) in std::fs::read_to_string(&path)
                .expect("read Rust source")
                .lines()
                .enumerate()
            {
                if source.contains("Confirm::new") {
                    offences.push(format!("{}:{}", path.display(), line + 1));
                }
            }
        }
        assert!(
            offences.is_empty(),
            "Confirm::new must be centralized under src/cli or src/tui:\n{}",
            offences.join("\n")
        );
    }

    #[test]
    fn operator_action_covers_every_prompting_combination() {
        let cases = [
            (false, false, None, OperatorAction::Skip),
            (false, false, Some("guess"), OperatorAction::Skip),
            (false, true, None, OperatorAction::PromptRequired),
            (
                false,
                true,
                Some("guess"),
                OperatorAction::PromptWithDefault("guess".into()),
            ),
            (true, false, None, OperatorAction::Skip),
            (true, false, Some("guess"), OperatorAction::Skip),
            (true, true, None, OperatorAction::Skip),
            (true, true, Some("guess"), OperatorAction::Skip),
        ];

        for (name_set, can_prompt, guess, expected) in cases {
            assert_eq!(operator_action(name_set, can_prompt, guess), expected);
        }
    }

    #[test]
    fn password_stdin_line_parsing_strips_only_the_line_ending() {
        use std::io::Cursor;

        assert_eq!(
            read_password_line(Cursor::new("secret\nrest")).unwrap(),
            "secret"
        );
        assert_eq!(
            read_password_line(Cursor::new("secret\r\n")).unwrap(),
            "secret"
        );
        assert_eq!(read_password_line(Cursor::new("secret")).unwrap(), "secret");
        assert_eq!(
            read_password_line(Cursor::new("secret  \n")).unwrap(),
            "secret  "
        );
        assert!(read_password_line(Cursor::new("\n")).is_err());
        assert!(read_password_line(Cursor::new("\r\n")).is_err());
        assert!(read_password_line(Cursor::new("")).is_err());
    }

    #[test]
    fn password_stdin_parses_on_both_login_forms() {
        let session = Cli::try_parse_from(["aic", "session", "login", "--password-stdin"]).unwrap();
        assert!(matches!(
            session.command,
            Some(Command::Session {
                command: SessionCommand::Login {
                    password_stdin: true,
                    ..
                }
            })
        ));

        let alias = Cli::try_parse_from(["aic", "login", "--password-stdin"]).unwrap();
        assert!(matches!(
            alias.command,
            Some(Command::Login {
                password_stdin: true,
                ..
            })
        ));
    }

    #[test]
    fn every_command_variant_is_classified_for_tenant_auth() {
        let cases = [
            (vec!["aic", "agent"], false),
            (vec!["aic", "login"], false),
            (vec!["aic", "logout"], false),
            (vec!["aic", "stop"], false),
            (vec!["aic", "status"], false),
            (vec!["aic", "session", "status"], false),
            (vec!["aic", "ctx", "current"], false),
            (vec!["aic", "ctx", "use", "sandbox"], false),
            // The one subcommand-sensitive row: `ctx rm` reads the vault and
            // touches the tenant, so classifying the whole `ctx` group as
            // false (as it was) sends it past the unlock preflight.
            (vec!["aic", "ctx", "rm", "UAT"], true),
            (vec!["aic", "settings", "list"], false),
            (vec!["aic", "whoami"], true),
            (vec!["aic", "esv", "list"], true),
            (vec!["aic", "managed", "list"], true),
            (vec!["aic", "idm", "status"], true),
            (vec!["aic", "sync", "mappings"], true),
            (vec!["aic", "logs", "sources"], true),
            (vec!["aic", "journey", "list"], true),
            (vec!["aic", "role", "list"], true),
            (vec!["aic", "access", "list"], true),
            (vec!["aic", "jwt-bearer", "setup"], true),
            (
                vec!["aic", "auth", "--as-id", "user", "--client-id", "client"],
                true,
            ),
            (vec!["aic", "oauth", "list"], true),
            (vec!["aic", "saml", "metadata", "inspect", "in.xml"], false),
            (vec!["aic", "saml", "metadata", "sanitise", "in.xml"], false),
            // `saml` splits three ways, and the middle row is the one worth
            // pinning: `metadata export` reaches the tenant, but over a JSP
            // that takes no authentication, so demanding an unlock would
            // require a credential the request never sends.
            (
                vec![
                    "aic",
                    "saml",
                    "metadata",
                    "export",
                    "https://sp.example.com",
                ],
                false,
            ),
            (vec!["aic", "saml", "list"], true),
            (vec!["aic", "saml", "show", "https://sp.example.com"], true),
            (vec!["aic", "secretmap", "list"], true),
            (vec!["aic", "promotion", "status"], true),
            (vec!["aic", "workspace", "init"], true),
            (vec!["aic", "script", "list"], true),
        ];

        for (argv, expected) in cases {
            let command = Cli::try_parse_from(argv).unwrap().command.unwrap();
            assert_eq!(command.needs_tenant_auth(), expected);
            // Keep this match exhaustive so adding a root command forces an
            // explicit test classification as well as a production one.
            match command {
                Command::Agent { .. }
                | Command::Login { .. }
                | Command::Logout
                | Command::Stop
                | Command::Status
                | Command::Session { .. }
                | Command::Ctx { .. }
                | Command::Settings { .. }
                | Command::Whoami { .. }
                | Command::Esv { .. }
                | Command::Managed { .. }
                | Command::Idm { .. }
                | Command::Sync { .. }
                | Command::Logs { .. }
                | Command::Journey { .. }
                | Command::Role { .. }
                | Command::Promotion { .. }
                | Command::Access { .. }
                | Command::Policy { .. }
                | Command::JwtBearer { .. }
                | Command::Auth { .. }
                | Command::Oauth { .. }
                | Command::Saml { .. }
                | Command::Secretmap { .. }
                | Command::Workspace { .. }
                | Command::Script { .. } => {}
            }
        }
    }
}
