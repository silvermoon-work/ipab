# Open Apps on the IPAB 0.3 Host

`ipab open` resolves content and selects an App in one workbench, then asks the
L1 Host to start or reuse an activity. The L0 kernel owns both the content tree
and the Trust decisions used for launch. An App can implement its own document
workflow or use
[`@ipab/open-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/open-sdk);
SDK features are not Host guarantees.

## Input and registration

`open TARGET` accepts a workbench tree path (for example `/docs/plan`), a bare
CID, or `ipfs://<cid>[/<subpath>]`. A path is resolved in the selected
workbench, not on the CLI machine's filesystem. CID references address content
available through that workbench; they are not a request to find it in another
workbench. To open a local Content Bundle directory or CAR, first import and
bind it with `ipab fs set PATH SOURCE_OR_CID`. The old `ipab://` scheme is
rejected.

App **registration**, unlike `open`, accepts an App Bundle directory or CAR from
the local filesystem as well as an existing CID:

```sh
ipab app set notes ./app.notes.car
ipab binding set SCHEMA_CID notes
ipab open /docs/plan --no-browser --json
ipab open /docs/plan --app notes --force-new
```

Replace `SCHEMA_CID` with the exact Content Bundle type CID (TID). The App must
be trusted to run, regardless of how it was selected. `ipab exec APP` starts an
App by registered name or CID without resolving a content target.

### Routing

1. If given, `--app APP` selects an App by a registered name under `/ipab/apps`
   or an exact App CID. It bypasses automatic type routing.
2. Otherwise, a Content Bundle with a TID uses the exact link at
   `/ipab/bindings/<schemaCid>`. Similar schemas, file extensions and version
   numbers are not routing keys.
3. If there is no exact binding or the target has no Bundle TID, a configured
   `/ipab/open/fallback` App may open it in read-only mode. Configure it with
   `ipab binding fallback set APP`. The CLI passes `--read-only` and rejects
   attempts to override that mode with passthrough arguments; the App must honor
   the mode. An invalid configured binding errors rather than falling through to
   another App.

The CLI passes the resolved content CID to the selected App, not a writable
target handle. For a file opened through the fallback, the CLI also passes the
last component of the target path as `--ipab-target-name=NAME` when available.
This name is display metadata, not a path to a local file or a routing key. With
automatic routing, the exact binding and fallback are taken from one tree
snapshot. `--remote NAME` changes the selected workbench through its configured
mTLS Gateway; it does not add another registry to the lookup or synchronize
content.

## Activity lifecycle and handoff

`open` returns an `activityId` and can reuse a matching running activity for the
same App and target. Use `--force-new` for an independent activity, or
`--singleton` for one App instance per workbench; these options cannot be used
together. `exec` has no content target to reuse but also supports singleton
mode. A stopped or terminated activity is not resumed or reused.

Use the returned activity ID in place of `ACTIVITY_ID`:

```sh
ipab session inspect ACTIVITY_ID --json
ipab session wait ACTIVITY_ID --after-seq 0 --timeout 30000 --json
ipab session note get ACTIVITY_ID --json
ipab session note set ACTIVITY_ID "Review the next milestone" --expected-version 0
ipab session suspend ACTIVITY_ID --json
```

Pass the current note version to `note set` and the previous result's `nextSeq`
to each subsequent `wait`; stop polling if `terminated` is true.
`session suspend` requests a single five-second L0 `session.stop` window, not a
save or a restorable process snapshot. `session kill` requests forced
termination. A Handoff Note is versioned activity metadata for the next
participant, not a content save or publication.

### Saving content

The input CID is immutable. Apps own their editing and persistence workflows:
confirm the App's save and obtain its new content before suspending an activity.
The Host does not negotiate dirty state or Checkpoints, mount or restore drafts,
or automatically write back to the path used by `open`. Closing an App view is
not confirmation of a save.

If a new result should replace a tree path, explicitly publish the App's
exported Bundle or an available CID. For example, replace `NEW_CID` and
`OLD_CID` with the result CID and the path CID you edited from:

```sh
ipab fs set /docs/plan NEW_CID --expect OLD_CID
```

On conflict, inspect the path and reconcile the versions before retrying.
Knowing a CID does not by itself guarantee its availability or retention.

## MCP Apps and `ipab mcp` stdio bridge

On a local open with a Web URL, the CLI normally opens the system browser. Use
`--no-browser` or `IPAB_NO_BROWSER=1` to suppress that action without disabling
the activity. The L1 Web Host serves MCP Apps on loopback and renders the App's
`ui://` HTML resource in a sandboxed iframe. The `webUrl` fragment is a
capability token: do not log or share it. Remote Gateway opens do not issue this
local browser URL. UI isolation does not sandbox the trusted Node App process.

`ipab mcp` connects to the running Host and reserves stdout for MCP frames. It
exposes static control tools such as `session_open`, `session_inspect`,
`session_suspend` and the Handoff Note tools. With Host support for
`activityExpectedSessionId`, it also bridges running MCP Apps' dynamic tools and
`ui://` resources. This is not the former Console privilege or child-session
embedding API. See the [command reference](reference.md) for the control tools
and the [Trust Model](../SECURITY.md#trust-model) for authorization boundaries.
