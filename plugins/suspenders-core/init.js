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
        setup: null,
        nodes: [],
        checkpoints: [],
        profile: "local",
        backupDir: "",
        busy: false,
    };

    function redraw() {
        changed.Fire();
    }

    backupDirEditor.Changed.Connect((text) => {
        state.backupDir = text || "";
        redraw();
    });

    function isDegraded() {
        const d = state.durability;
        if (d == null) return false;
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

    function refreshAll() {
        if (!Server.IsLive()) return;
        task.spawn(async () => {
            const [durRes, setupRes, nodesRes] = await Promise.all([
                Server.RequestAsync("GET", "/v1/durability"),
                Server.RequestAsync("GET", "/v1/setup"),
                Server.RequestAsync("GET", "/v1/nodes"),
            ]);
            if (durRes && durRes.ok && durRes.json) {
                state.durability = durRes.json;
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
            const routed = Sessions.Routed();
            if (routed && routed.id) {
                const cpRes = await Server.RequestAsync(
                    "GET",
                    `/v1/sessions/${Server.EncodeUri(routed.id)}/checkpoints`
                );
                if (cpRes && cpRes.ok && Array.isArray(cpRes.json)) {
                    state.checkpoints = cpRes.json;
                }
            }
            redraw();
        });
    }

    Server.Connected.Connect((up) => {
        if (up) {
            refreshAll();
        }
    });
    if (Server.IsLive()) {
        refreshAll();
    }

    function createCheckpoint() {
        const routed = Sessions.Routed();
        if (!routed || !routed.id || state.busy) return;
        state.busy = true;
        redraw();
        task.spawn(async () => {
            const res = await Server.RequestAsync(
                "POST",
                `/v1/sessions/${Server.EncodeUri(routed.id)}/checkpoints`,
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
            const res = await Server.RequestAsync("POST", "/v1/setup", body);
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
        render: (_view, _props) => {
            const setup = state.setup;
            const profile = (setup && setup.durability_profile) || "local";
            const msbLine =
                setup && setup.msb_ready
                    ? `MicroVM: ready (${setup.msb_version || "msb"})`
                    : "MicroVM: not detected (using local Hands)";
            const nodesLine = `Connected nodes: ${state.nodes.length}`;
            const cpLine = `Checkpoints (session): ${state.checkpoints.length}`;
            const statusColor = isDegraded() ? "status-danger" : "text-muted";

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
                [
                    ui.text(I18n.T("popover.title"), { size: 13, weight: "semibold", color: "text-chrome" }),
                    ui.text(`Profile: ${profile}`, { size: 12, color: statusColor }),
                    ui.text(msbLine, { size: 12, color: "text-muted" }),
                    ui.text(nodesLine, { size: 12, color: "text-muted" }),
                    ui.text(cpLine, { size: 12, color: "text-muted" }),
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
                    ]),
                ]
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
