// Suspenders Lane A built-in plugin:
// - Quiet session.header pill showing active Hand/Node (or danger button only when durability is degraded)
// - Popover with durability summary, connected nodes, and one-click Checkpoint / Setup
// - Modal setup dialog talking to `GET/POST /v1/setup` for Hands & Durability configuration

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const ANCHOR = "session-header-anchor";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Popover = ctx.GetService("Popover");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const Theme = ctx.GetService("Theme");

    const changed = ctx.CreateSignal();
    const backupDirEditor = ctx.CreateEditor();

    const state = {
        durability: null,
        durabilityError: null,
        setup: null,
        nodes: [],
        checkpoints: [],
        checkpointsSessionId: null,
        checkpointsError: null,
        profile: "local",
        backupDir: "",
        busy: false,
    };

    let globalRefreshSeq = 0;
    let checkpointRefreshSeq = 0;

    function redraw() {
        changed.Fire();
    }

    function currentRoutedId() {
        const routed = Sessions.Routed();
        return routed && routed.id ? routed.id : null;
    }

    function extractDurabilityReport(payload) {
        if (payload == null || typeof payload !== "object") return null;
        if (payload.report != null && typeof payload.report === "object") {
            return payload.report;
        }
        if (Array.isArray(payload.hands) || typeof payload.degraded_hands === "number") {
            return payload;
        }
        return null;
    }

    function extractCheckpoints(payload) {
        if (Array.isArray(payload)) return payload;
        if (payload != null && typeof payload === "object" && Array.isArray(payload.checkpoints)) {
            return payload.checkpoints;
        }
        return null;
    }

    async function safeRequest(method, path, body) {
        try {
            if (body !== undefined) {
                return await Server.RequestAsync(method, path, body);
            }
            return await Server.RequestAsync(method, path);
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    }

    function syncSessionChange(nextSid) {
        if (state.checkpointsSessionId !== nextSid) {
            state.checkpointsSessionId = nextSid;
            state.checkpoints = [];
            state.checkpointsError = null;
            checkpointRefreshSeq += 1;
            return true;
        }
        return false;
    }

    function visibleCheckpointsFor(sessionId) {
        const sid = sessionId || currentRoutedId();
        if (!sid || state.checkpointsSessionId !== sid) {
            return [];
        }
        return state.checkpoints;
    }

    backupDirEditor.Changed.Connect((text) => {
        state.backupDir = text || "";
        redraw();
    });

    function isDegraded() {
        const d = extractDurabilityReport(state.durability);
        if (d == null) return false;
        if (typeof d.degraded_hands === "number" && d.degraded_hands > 0) {
            return true;
        }
        const hands = Array.isArray(d.hands) ? d.hands : [];
        for (const h of hands) {
            if (h && h.degraded === true) {
                return true;
            }
        }
        return false;
    }

    function pillLabel() {
        if (isDegraded()) {
            return I18n.T("pill.degraded");
        }
        const n = state.nodes.length;
        if (n > 0) {
            return `Nodes (${n})`;
        }
        const s = state.setup;
        if (s && s.msb_ready) {
            return "MicroVM";
        }
        return I18n.T("pill.local");
    }

    function refreshCheckpoints(targetSid) {
        const sid = targetSid !== undefined ? targetSid : currentRoutedId();
        syncSessionChange(sid);
        if (!Server.IsLive() || !sid) {
            redraw();
            return;
        }
        const seq = ++checkpointRefreshSeq;
        task.spawn(async () => {
            const cpRes = await safeRequest(
                "GET",
                `/v1/sessions/${Server.EncodeUri(sid)}/checkpoints`
            );
            // Ignore stale or out-of-order results after a newer request or session switch.
            if (seq !== checkpointRefreshSeq || currentRoutedId() !== sid) {
                return;
            }
            const cps = cpRes && cpRes.ok ? extractCheckpoints(cpRes.json) : null;
            if (cps !== null) {
                state.checkpointsSessionId = sid;
                state.checkpoints = cps;
                state.checkpointsError = null;
            } else {
                state.checkpointsSessionId = sid;
                state.checkpoints = [];
                state.checkpointsError =
                    (cpRes && (cpRes.error || cpRes.text)) || "Checkpoint request failed";
            }
            redraw();
        });
    }

    function refreshAll() {
        const sid = currentRoutedId();
        syncSessionChange(sid);
        if (!Server.IsLive()) {
            redraw();
            return;
        }
        const reqSeq = ++globalRefreshSeq;
        refreshCheckpoints(sid);
        task.spawn(async () => {
            const [durRes, setupRes, nodesRes] = await Promise.all([
                safeRequest("GET", "/v1/durability"),
                safeRequest("GET", "/v1/setup"),
                safeRequest("GET", "/v1/nodes"),
            ]);
            if (reqSeq !== globalRefreshSeq) {
                return;
            }
            const report = durRes && durRes.ok ? extractDurabilityReport(durRes.json) : null;
            if (report !== null) {
                state.durability = report;
                state.durabilityError = null;
            } else {
                state.durabilityError =
                    (durRes && (durRes.error || durRes.text)) || "Durability request failed";
            }
            if (setupRes && setupRes.ok && setupRes.json) {
                state.setup = setupRes.json;
                state.profile = setupRes.json.durability_profile || "local";
                const bd = setupRes.json.backup_dir || "";
                if (state.backupDir !== bd) {
                    state.backupDir = bd;
                    backupDirEditor.SetText(bd);
                }
            }
            if (nodesRes && nodesRes.ok && Array.isArray(nodesRes.json)) {
                state.nodes = nodesRes.json;
            }
            redraw();
        });
    }

    if (Sessions && Sessions.RoutedChanged && typeof Sessions.RoutedChanged.Connect === "function") {
        Sessions.RoutedChanged.Connect((session) => {
            const nextSid = (session && session.id) || currentRoutedId();
            if (syncSessionChange(nextSid)) {
                redraw();
                if (nextSid && Server.IsLive()) {
                    refreshCheckpoints(nextSid);
                }
            }
        });
    }

    Server.Connected.Connect((up) => {
        if (up) {
            refreshAll();
        } else {
            globalRefreshSeq += 1;
            checkpointRefreshSeq += 1;
            state.durability = null;
            state.durabilityError = null;
            state.checkpoints = [];
            state.checkpointsSessionId = null;
            state.checkpointsError = null;
            redraw();
        }
    });
    if (Server.IsLive()) {
        refreshAll();
    }

    function createCheckpoint() {
        const routed = Sessions.Routed();
        if (!routed || !routed.id || state.busy) return;
        const targetSid = routed.id;
        state.busy = true;
        redraw();
        task.spawn(async () => {
            const res = await safeRequest(
                "POST",
                `/v1/sessions/${Server.EncodeUri(targetSid)}/checkpoints`,
                {}
            );
            state.busy = false;
            if (res && res.ok) {
                Toast.Success(I18n.T("toast.checkpoint.ok"));
                refreshAll();
            } else {
                Toast.Error(
                    I18n.T("toast.checkpoint.err"),
                    (res && (res.error || res.text)) || "Request failed"
                );
                redraw();
            }
        });
    }

    function saveSetup() {
        if (state.busy) return;
        state.busy = true;
        redraw();
        task.spawn(async () => {
            const trimmed = (state.backupDir || "").trim();
            const body = {
                durability_profile: state.profile,
                backup_dir: trimmed.length > 0 ? trimmed : null,
                clear_backup_dir: trimmed.length === 0,
                completed: true,
            };
            const res = await safeRequest("POST", "/v1/setup", body);
            state.busy = false;
            if (res && res.ok) {
                Toast.Success(I18n.T("toast.setup.ok"));
                Dialog.Close();
                refreshAll();
            } else {
                Toast.Error(
                    I18n.T("toast.setup.err"),
                    (res && (res.error || res.text)) || "Request failed"
                );
                redraw();
            }
        });
    }

    function togglePopover() {
        if (!Popover.IsOpen("hands")) {
            refreshAll();
        }
        Popover.Toggle({
            id: "hands",
            anchorKey: ANCHOR,
            triggerKey: "suspenders-hands-trigger",
            side: "bottom",
            align: "end",
            gap: 8,
        });
    }

    function openSetupDialog() {
        Popover.Close();
        refreshAll();
        Dialog.Open("setup");
    }

    ctx.AddCommand({
        id: "setup",
        title: I18n.T("command.setup"),
        group: "Suspenders",
        keywords: "suspenders hands durability setup microvm backup nodes",
        run: () => {
            openSetupDialog();
            return null;
        },
    });

    ctx.AddCommand({
        id: "checkpoint",
        title: I18n.T("command.checkpoint"),
        group: "Suspenders",
        section: "session",
        requiresSession: true,
        keywords: "suspenders checkpoint durability snapshot",
        run: () => {
            createCheckpoint();
            return null;
        },
    });

    ctx.AddSlot({
        id: "hands-pill",
        at: "session.header",
        order: 15,
        render: (view, props) => {
            if (!Server.IsLive()) return null;
            const label = pillLabel();
            const degraded = isDegraded();
            const open = Popover.IsOpen("hands");
            const version = `${changed.Version()}:${label}:${degraded}:${open}:${Theme.Current().id}:${Theme.IsDark()}`;
            return view.Memo(`suspenders-pill-${props.sessionId || ""}`, version, () =>
                ui.button({
                    key: "suspenders-hands-trigger",
                    text: label,
                    variant: degraded ? "danger" : open ? "neutral" : "ghost",
                    size: "small",
                    onPress: togglePopover,
                })
            );
        },
    });

    ctx.AddPopover({
        id: "hands",
        title: I18n.T("popover.title"),
        render: (_view, props) => {
            const setup = state.setup;
            const profile = (setup && setup.durability_profile) || "local";
            const msbLine =
                setup && setup.msb_ready
                    ? `MicroVM: ready (${setup.msb_version || "msb"})`
                    : "MicroVM: not detected (using local Hands)";
            const nodesLine = `Connected nodes: ${state.nodes.length}`;
            const cps = visibleCheckpointsFor(props && props.sessionId);
            const cpLine = `Checkpoints (session): ${cps.length}`;
            const statusColor = isDegraded() ? "status-danger" : "text-muted";

            const children = [
                ui.text(I18n.T("popover.title"), {
                    size: 13,
                    weight: "semibold",
                    color: "text-chrome",
                }),
                ui.text(`Profile: ${profile}`, { size: 12, color: statusColor }),
                ui.text(msbLine, { size: 12, color: "text-muted" }),
                ui.text(nodesLine, { size: 12, color: "text-muted" }),
                ui.text(cpLine, { size: 12, color: "text-muted" }),
            ];
            if (state.durabilityError) {
                children.push(
                    ui.text(`Durability refresh failed: ${state.durabilityError}`, {
                        size: 12,
                        color: "status-danger",
                        wrap: true,
                    })
                );
            }
            children.push(
                ui.row({ gap: 6, pt: 4 }, [
                    ui.button({
                        key: "suspenders-btn-cp",
                        text: I18n.T("popover.checkpoint"),
                        variant: "neutral",
                        size: "small",
                        disabled: state.busy,
                        onPress: createCheckpoint,
                    }),
                    ui.button({
                        key: "suspenders-btn-setup",
                        text: I18n.T("popover.setup"),
                        variant: "ghost",
                        size: "small",
                        onPress: openSetupDialog,
                    }),
                ])
            );

            return ui.col(
                {
                    key: "suspenders-hands-card",
                    w: 320,
                    pad: 12,
                    gap: 8,
                    radius: 8,
                    fill: "surface-1",
                    shadow: "floating",
                },
                children
            );
        },
    });

    ctx.AddDialog({
        id: "setup",
        title: I18n.T("dialog.title"),
        size: "normal",
        render: (_view, _props) => {
            const setup = state.setup;
            const msb =
                setup && setup.msb_ready
                    ? `Microsandbox ${setup.msb_version || "ready"}`
                    : "Not installed (local host Hands active)";
            return ui.col({ key: "suspenders-setup-root", w: "full" }, [
                ui.dialogHeader({
                    title: I18n.T("dialog.title"),
                    description: "Configure compute Hands and durable checkpoints.",
                }),
                ui.col({ key: "suspenders-setup-body", w: "full", gap: 12, px: 16, pb: 16 }, [
                    ui.text(
                        "Provider API keys are managed in Settings > Providers and stay on the Brain host.",
                        { size: 12, color: "text-muted", wrap: true }
                    ),
                    ui.col({ gap: 4 }, [
                        ui.text("Compute Backend", { size: 12, weight: "semibold", color: "text-chrome" }),
                        ui.text(`Local MicroVM: ${msb}`, { size: 12, color: "text-muted" }),
                        ui.text(`Remote Nodes connected: ${state.nodes.length}`, { size: 12, color: "text-muted" }),
                    ]),
                    ui.col({ gap: 6 }, [
                        ui.text("Durability Profile", { size: 12, weight: "semibold", color: "text-chrome" }),
                        ui.row({ gap: 8 }, [
                            ui.button({
                                key: "profile-local",
                                text: "Local",
                                variant: state.profile === "local" ? "primary" : "neutral",
                                size: "small",
                                onPress: () => {
                                    state.profile = "local";
                                    redraw();
                                },
                            }),
                            ui.button({
                                key: "profile-node",
                                text: "Node / Backup Folder",
                                variant: state.profile === "node" ? "primary" : "neutral",
                                size: "small",
                                onPress: () => {
                                    state.profile = "node";
                                    redraw();
                                },
                            }),
                        ]),
                    ]),
                    ui.col({ gap: 4, w: "full" }, [
                        ui.text("Optional Backup Folder (e.g. ~/suspenders-backups)", {
                            size: 12,
                            weight: "semibold",
                            color: "text-chrome",
                        }),
                        ui.field({
                            key: "suspenders-backup-dir",
                            w: "full",
                            editor: backupDirEditor,
                            placeholder: "~/suspenders-backups",
                        }),
                    ]),
                    ui.row({ w: "full", gap: 8, pt: 4 }, [
                        ui.spacer(),
                        ui.button({
                            key: "suspenders-setup-close",
                            text: I18n.T("dialog.close"),
                            variant: "ghost",
                            size: "small",
                            onPress: () => Dialog.Close(),
                        }),
                        ui.button({
                            key: "suspenders-setup-save",
                            text: I18n.T("dialog.save"),
                            variant: "primary",
                            size: "small",
                            disabled: state.busy,
                            onPress: saveSetup,
                        }),
                    ]),
                ]),
            ]);
        },
    });
});
