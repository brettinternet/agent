# Config v2 (`schema_version: 2`)

Agent configuration uses `schema_version: 2` across `agent.yaml` (shared
defaults) and `agent.local.yaml` (gitignored per-host overrides). `loadConfig()`
fails closed on any v1 file (missing `schema_version: 2` or containing removed
v1 top-level keys) and delegates every `extensions.<id>` block directly to that
extension's own Zod schema.

## Top-Level Structure

| Section          | Purpose                                                                                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema_version` | Required literal `2` in `agent.yaml` and `agent.local.yaml`                                                                                                                                                                           |
| `models`         | Named model profiles: `primary`, `deep`, `triage`, `compaction`, optional `fallbacks`, and optional `shadow` (live candidate dry-runs with dedicated `budgets`)                                                                       |
| `budgets`        | Spend & step circuit breakers (`daily_usd`, `per_turn_usd`, `per_deep_job_usd`, `max_tool_steps_per_turn`)                                                                                                                            |
| `context`        | Context window & compaction settings (`idle_rollover_minutes`, `max_tokens`, `keep_recent_tokens`)                                                                                                                                    |
| `policy`         | `deny`, `approve`, `labels`, and per-host trust `hosts`                                                                                                                                                                               |
| `inbox`          | Unified notification proxy (`enabled`, `bind`, `port`, `adapters`, `sources`, `triage`, `budget`, `quiet_hours`, `presence`)                                                                                                          |
| `channels`       | `telegram`, `tell`, and `unharness` (including `live_voice` and `push`)                                                                                                                                                               |
| `voice`          | Channel-neutral `stt` (provider, local Whisper and cloud models, `allow_cloud_fallback`); legacy `channels.telegram.voice` still loads                                                                                                |
| `extensions`     | All domain and integration configs (`memory`, `macos`, `web`, `herdr`, `system`, `repos`, `skills`, `watch`, `home_assistant`, `github`, `miniflux`, `linkding`, `mealie`, `sparkyfitness`, `media`, plus `type: mcp_remote` entries) |

## v1-to-v2 Key Mapping

| v1 Key                                                | v2 Key                                                | Notes                                                                                                   |
| ----------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| _(no `schema_version`)_                               | `schema_version: 2`                                   | Required in both `agent.yaml` and `agent.local.yaml`                                                    |
| `model.*`                                             | `models.primary.*`                                    | `provider`, `id`, `thinking`, `max_tokens`                                                              |
| `models.fallback`                                     | `models.fallbacks`                                    | Array of `{ provider, id, thinking?, max_tokens? }`; also the backup during a provider outage           |
| `models.deep` / `models.triage` / `models.compaction` | `models.deep` / `models.triage` / `models.compaction` | Unchanged named profile keys under `models`                                                             |
| `budgets.*`                                           | `budgets.*`                                           | Unchanged                                                                                               |
| `context.idle_reset_hours`                            | `context.idle_rollover_minutes`                       | Multiply hours by 60 (e.g. `8` -> `480`, `4` -> `240`, `0` -> `0`)                                      |
| `tools.lazy_loading`                                  | _(removed in BL-62)_                                  | Pinned tool dispatch won the BL-62 benchmark; lazy loading was deleted                                  |
| `tools.always_loaded_groups`                          | _(removed in BL-62)_                                  | Pinned tool dispatch loads all enabled tools in a fixed order                                           |
| `hosts.<name>.*`                                      | `policy.hosts.<name>.*`                               | Per-host `trust_profile` (`standard` or `restricted`) and optional `capabilities.<cap>` label overrides |
| `policy.allow_reminder_lists`                         | `extensions.reminders.allow_lists`                    | Moved to owning `reminders` extension                                                                   |
| `policy.allow_note_folders`                           | `extensions.notes.write_folders`                      | Folder-scoped `read_folders` / `write_folders` / `default_folder` in the owning `notes` extension       |
| `policy.allow_calendars`                              | `extensions.calendar.allow_calendars`                 | Moved to owning `calendar` extension                                                                    |
| `policy.*`                                            | `policy.*`                                            | Core policy keys (`deny`, `approve`, `labels`, `hosts`)                                                 |
| `inbox.*`                                             | `inbox.*`                                             | Unchanged                                                                                               |
| `channels.*`                                          | `channels.*`                                          | Unchanged (`telegram`, `tell`, `unharness`)                                                             |
| `channels.telegram.voice.*`                           | `voice.stt.*`                                         | Legacy block still loads; `voice.stt` keys in the same file win                                         |
| `memory.*`                                            | `extensions.memory.*`                                 | Moved under `extensions`                                                                                |
| `macos.notes_vault_dir`                               | `extensions.notes.vault_dir`                          | Legacy alias removed; use `extensions.notes.vault_dir`                                                  |
| `macos.*`                                             | `extensions.macos.*`                                  | Moved under `extensions`                                                                                |
| `web.*`                                               | `extensions.web.*`                                    | Moved under `extensions`                                                                                |
| `reader.*`                                            | `extensions.reader.*`                                 | Moved under `extensions`                                                                                |
| `herdr.*`                                             | `extensions.herdr.*`                                  | Moved under `extensions`                                                                                |
| `system.*`                                            | `extensions.system.*`                                 | Moved under `extensions`                                                                                |
| `repos.*`                                             | `extensions.repos.*`                                  | Moved under `extensions`                                                                                |
| `skills.*`                                            | `extensions.skills.*`                                 | Moved under `extensions`                                                                                |
| `watch.*`                                             | `extensions.watch.*`                                  | Moved under `extensions`                                                                                |
| `home_assistant.*`                                    | `extensions.home_assistant.*`                         | Moved under `extensions`                                                                                |
| `github.*`                                            | `extensions.github.*`                                 | Moved under `extensions`                                                                                |
| `miniflux.*`                                          | `extensions.miniflux.*`                               | Moved under `extensions`                                                                                |
| `linkding.*`                                          | `extensions.linkding.*`                               | Moved under `extensions`                                                                                |
| `mealie.*`                                            | `extensions.mealie.*`                                 | Moved under `extensions`                                                                                |
| `sparkyfitness.*`                                     | `extensions.sparkyfitness.*`                          | Moved under `extensions`                                                                                |
| `media.*`                                             | `extensions.media.*`                                  | Moved under `extensions`                                                                                |
| `mcp.servers.<id>.*`                                  | `extensions.<id>.*` with `type: mcp_remote`           | Add `type: mcp_remote` to each remote MCP server block                                                  |

## Migrating `agent.local.yaml`

1. Add `schema_version: 2` at the top of `agent.local.yaml`.
2. Move any overridden keys according to the table above (most commonly `model:`
   -> `models.primary:`, `hosts:` -> `policy.hosts:`, `mcp.servers.<id>:` ->
   `extensions.<id>:` with `type: mcp_remote`, and domain/integration blocks
   under `extensions:`).
3. Validate the migrated configuration:

   ```sh
   task doctor
   ```

4. If running the local service, restart it after `task doctor` passes:

   ```sh
   task service:restart
   ```
