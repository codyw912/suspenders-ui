// Suspenders Lane A built-in plugin:
// - Session-header pill showing the routed session's recovery state (and retaining genuine
//   deployment-wide alerts separately) without inferring local placement from the Brain host
// - Popover with routed session recovery state, reason or last recoverable checkpoint,
//   truthful placement (or unknown), deployment status, and one-click Checkpoint / Setup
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
        setupLoaded: false,
        nodes: [],
        nodesLoaded: false,
        nodesError: null,
        sessionId: null,
        sessionStateKind: "loading", // "loading" | "ready" | "no_hand" | "error"
        sessionRecoveryState: null, // "no_hand" | "unprotected" | "healthy" | "degraded" | null
        sessionHandId: null,
        sessionStatus: null,
        sessionCheckpoints: [],
        sessionError: null,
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

    function extractSessionCheckpointsPayload(payload) {
        if (Array.isArray(payload)) {
            return {
                handId: null,
                recoveryState: null,
                explicitNoHand: false,
                status: null,
                checkpoints: payload,
            };
        }
        if (payload != null && typeof payload === "object" && Array.isArray(payload.checkpoints)) {
            const handId = typeof payload.hand_id === "string" ? payload.hand_id : null;
            const recoveryState =
                typeof payload.recovery_state === "string" ? payload.recovery_state : null;
            const status =
                payload.status && typeof payload.status === "object" ? payload.status : null;
            const explicitNoHand =
                recoveryState === "no_hand" ||
                (recoveryState === null &&
                    Object.prototype.hasOwnProperty.call(payload, "hand_id") &&
                    payload.hand_id === null &&
                    status === null &&
                    payload.checkpoints.length === 0);
            return {
                handId,
                recoveryState,
                explicitNoHand,
                status,
                checkpoints: payload.checkpoints,
            };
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
            return { ok: false, status: 0, error: err && err.message ? err.message : String(err) };
        }
    }

    function syncSessionChange(nextSid) {
        if (state.sessionId !== nextSid) {
            state.sessionId = nextSid;
            state.sessionStateKind = nextSid ? "loading" : "ready";
            state.sessionRecoveryState = null;
            state.sessionHandId = null;
            state.sessionStatus = null;
            state.sessionCheckpoints = [];
            state.sessionError = null;
            checkpointRefreshSeq += 1;
            return true;
        }
        return false;
    }

    function findHandReportInDurability(sid, handId) {
        const d = extractDurabilityReport(state.durability);
        if (!d || !Array.isArray(d.hands)) return null;
        if (handId) {
            const byHand = d.hands.find((h) => h && h.hand_id === handId);
            if (byHand) return byHand;
        }
        if (sid) {
            const bySess = d.hands.find((h) => h && h.session_id === sid);
            if (bySess) return bySess;
        }
        return null;
    }

    function deploymentDegradedHands() {
        const d = extractDurabilityReport(state.durability);
        if (!d) return { count: 0, alertActive: false, hands: [] };
        const hands = Array.isArray(d.hands) ? d.hands.filter((h) => h && h.degraded === true) : [];
        const declared = typeof d.degraded_hands === "number" ? d.degraded_hands : 0;
        const count = Math.max(declared, hands.length);
        return {
            count,
            alertActive: Boolean(d.alert_active) || count > 0,
            hands,
        };
    }

    function hasDeploymentDegraded() {
        return deploymentDegradedHands().count > 0;
    }

    function hasRemoteNodesConfigured() {
        if (state.nodes.length > 0) return true;
        if (state.setup && typeof state.setup.connected_nodes === "number" && state.setup.connected_nodes > 0) {
            return true;
        }
        return false;
    }

    function isLocalOnlyConfirmed() {
        return (
            state.nodesLoaded &&
            !state.nodesError &&
            state.setupLoaded &&
            state.setup != null &&
            !hasRemoteNodesConfigured()
        );
    }

    function formatCheckpointTimestamp(ms) {
        if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
        try {
            return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
        } catch (_err) {
            return null;
        }
    }

    function resolveSessionRecovery(sessionId) {
        const sid = sessionId || currentRoutedId();
        if (!sid) {
            return { kind: "no_session" };
        }
        if (state.sessionId !== sid || state.sessionStateKind === "loading") {
            return { kind: "loading", sessionId: sid };
        }
        if (state.sessionStateKind === "no_hand") {
            return {
                kind: "no_hand",
                sessionId: sid,
                reason:
                    "No compute Hand is attached yet. Workspace checkpoint protection starts once a tool or terminal attaches a Hand.",
            };
        }
        if (state.sessionStateKind === "error") {
            return {
                kind: "unavailable",
                sessionId: sid,
                reason: state.sessionError || "Session checkpoint status refresh failed",
            };
        }

        const cps = state.sessionCheckpoints;
        const st = state.sessionStatus || findHandReportInDurability(sid, state.sessionHandId);
        const handId = state.sessionHandId || (st && st.hand_id) || null;
        const inner = st && st.status && typeof st.status === "object" ? st.status : null;
        const innerState =
            (inner && typeof inner.state === "string" ? inner.state : null) ||
            (st && st.degraded === true
                ? "degraded"
                : st && st.unprotected === true
                  ? "unprotected"
                  : st && st.healthy === true
                    ? "healthy"
                    : state.sessionRecoveryState);

        const lastCp = cps.length > 0 ? cps[cps.length - 1] : null;
        const latestCheckpointId =
            (st && typeof st.latest_checkpoint_id === "string" && st.latest_checkpoint_id) ||
            (lastCp && typeof lastCp.checkpoint_id === "string" && lastCp.checkpoint_id) ||
            null;
        const latestCapturedAtMs =
            (st && typeof st.latest_captured_at_ms === "number" ? st.latest_captured_at_ms : null) ||
            (lastCp && typeof lastCp.captured_at_ms === "number" ? lastCp.captured_at_ms : null);
        const uploadInFlight = Boolean((st && st.upload_in_flight) || (inner && inner.upload_in_flight));
        const consecutiveFailures =
            st && typeof st.consecutive_failures === "number" ? st.consecutive_failures : 0;
        const lastError =
            st && typeof st.last_error === "string" && st.last_error.trim().length > 0
                ? st.last_error.trim()
                : null;
        const statusReason =
            inner && typeof inner.reason === "string" && inner.reason.trim().length > 0
                ? inner.reason.trim()
                : null;

        if (innerState === "degraded" || (st && st.degraded === true)) {
            return {
                kind: "degraded",
                sessionId: sid,
                handId,
                status: st,
                latestCheckpointId,
                latestCapturedAtMs,
                checkpointCount: cps.length,
                uploadInFlight,
                reason: lastError || statusReason || "Recovery target missed",
            };
        }

        if (innerState === "unprotected") {
            if (consecutiveFailures > 0 || lastError !== null) {
                return {
                    kind: "unprotected_failed",
                    sessionId: sid,
                    handId,
                    status: st,
                    latestCheckpointId,
                    latestCapturedAtMs,
                    checkpointCount: cps.length,
                    uploadInFlight,
                    reason:
                        lastError ||
                        statusReason ||
                        "Checkpoint capture failed; no committed checkpoint yet",
                };
            }
            return {
                kind: "unprotected_pending",
                sessionId: sid,
                handId,
                status: st,
                latestCheckpointId,
                latestCapturedAtMs,
                checkpointCount: cps.length,
                uploadInFlight,
                reason: statusReason || "No committed checkpoint yet",
            };
        }

        if (innerState === "healthy" || latestCheckpointId !== null) {
            return {
                kind: "healthy",
                sessionId: sid,
                handId,
                status: st,
                latestCheckpointId,
                latestCapturedAtMs,
                checkpointCount: cps.length,
                uploadInFlight,
                reason: null,
            };
        }

        return {
            kind: "unprotected_pending",
            sessionId: sid,
            handId,
            status: st,
            latestCheckpointId: null,
            latestCapturedAtMs: null,
            checkpointCount: cps.length,
            uploadInFlight,
            reason: "No committed checkpoint yet",
        };
    }

    function canonicalizeFailureDomain(val) {
        if (typeof val === "string") {
            const trimmed = val.trim();
            return trimmed.length > 0 ? trimmed : null;
        }
        if (val && typeof val === "object" && val.labels && typeof val.labels === "object") {
            const keys = Object.keys(val.labels).sort();
            if (keys.length === 0) return null;
            return keys.map((k) => `${k}=${val.labels[k]}`).join("/");
        }
        return null;
    }

    function describeSessionPlacement(recovery) {
        if (recovery.kind === "no_session") {
            return "Placement: No session selected";
        }
        if (recovery.kind === "loading") {
            return "Placement: Checking...";
        }
        if (recovery.kind === "no_hand") {
            return "Placement: No active Hand";
        }
        if (recovery.kind === "unavailable") {
            return "Placement: Unknown (refresh failed)";
        }

        const st = recovery.status;
        const domain = st ? canonicalizeFailureDomain(st.failure_domain) : null;
        const ownership = st && typeof st.ownership === "string" ? st.ownership : null;

        if (domain && state.nodesLoaded && !state.nodesError && state.nodes.length > 0) {
            const matched = state.nodes.filter((n) => {
                if (!n || typeof n !== "object") return false;
                const nodeDom =
                    (n.durability && canonicalizeFailureDomain(n.durability.failure_domain)) ||
                    canonicalizeFailureDomain(n.failure_domain);
                return nodeDom === domain;
            });
            if (matched.length === 1) {
                const node = matched[0];
                const prov = node.provider ? ` (${node.provider})` : "";
                return `Placement: Remote node ${node.node_id || "unknown"}${prov}`;
            }
            if (matched.length > 1) {
                return `Placement: Unknown (multiple nodes in ${domain})`;
            }
        }

        if (isLocalOnlyConfirmed() && st) {
            if (ownership === "own_checkout") {
                return domain ? `Placement: Local checkout (${domain})` : "Placement: Local checkout";
            }
            if (state.setup && state.setup.msb_ready) {
                return domain ? `Placement: Local MicroVM (${domain})` : "Placement: Local MicroVM";
            }
            return domain ? `Placement: Local host (${domain})` : "Placement: Local host";
        }

        return domain ? `Placement: Unknown (${domain})` : "Placement: Unknown";
    }

    function describeBrainMicroVmLine() {
        const setup = state.setup;
        const remote = hasRemoteNodesConfigured();
        if (setup && setup.msb_ready) {
            const ver = setup.msb_version || "msb";
            return remote
                ? `Brain local msb: ready (${ver})`
                : `Local MicroVM: ready (${ver})`;
        }
        if (remote) {
            return "Brain local msb: not installed (remote workers run compute)";
        }
        if (isLocalOnlyConfirmed()) {
            return "Local MicroVM: not installed (local worktree Hands)";
        }
        if (state.setupLoaded && setup && setup.msb_ready === false) {
            return "Brain local msb: not installed (remote node status unknown)";
        }
        return "Brain local msb: unknown";
    }

    function resolvePill(sessionId, open) {
        const recovery = resolveSessionRecovery(sessionId);
        const deployDegraded = hasDeploymentDegraded();

        if (recovery.kind === "degraded") {
            return { text: I18n.T("pill.degraded"), variant: "danger" };
        }
        if (recovery.kind === "unprotected_failed") {
            return { text: I18n.T("pill.unprotected"), variant: "danger" };
        }
        if (recovery.kind === "unavailable") {
            return {
                text: deployDegraded ? I18n.T("pill.degraded") : I18n.T("pill.unavailable"),
                variant: "danger",
            };
        }
        if (deployDegraded) {
            return { text: I18n.T("pill.degraded"), variant: "danger" };
        }
        if (recovery.kind === "unprotected_pending") {
            return {
                text: recovery.uploadInFlight ? I18n.T("pill.capturing") : I18n.T("pill.pending"),
                variant: "neutral",
            };
        }
        if (recovery.kind === "healthy") {
            return {
                text: I18n.T("pill.healthy"),
                variant: open ? "neutral" : "ghost",
            };
        }
        if (recovery.kind === "no_hand") {
            return {
                text: I18n.T("pill.no_hand"),
                variant: open ? "neutral" : "ghost",
            };
        }
        if (recovery.kind === "loading") {
            return {
                text: I18n.T("pill.loading"),
                variant: open ? "neutral" : "ghost",
            };
        }

        // No routed session: fall back to truthful deployment-level indicator.
        if (state.nodes.length > 0) {
            return { text: `Nodes (${state.nodes.length})`, variant: open ? "neutral" : "ghost" };
        }
        if (state.setup && state.setup.msb_ready) {
            return { text: "MicroVM", variant: open ? "neutral" : "ghost" };
        }
        if (isLocalOnlyConfirmed()) {
            return { text: I18n.T("pill.local"), variant: open ? "neutral" : "ghost" };
        }
        return { text: I18n.T("pill.unknown"), variant: open ? "neutral" : "ghost" };
    }

    backupDirEditor.Changed.Connect((text) => {
        state.backupDir = text || "";
        redraw();
    });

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
            if (cpRes && cpRes.ok) {
                const parsed = extractSessionCheckpointsPayload(cpRes.json);
                if (parsed !== null && parsed.explicitNoHand) {
                    state.sessionId = sid;
                    state.sessionStateKind = "no_hand";
                    state.sessionRecoveryState = "no_hand";
                    state.sessionHandId = null;
                    state.sessionStatus = null;
                    state.sessionCheckpoints = [];
                    state.sessionError = null;
                } else if (parsed !== null) {
                    state.sessionId = sid;
                    state.sessionStateKind = "ready";
                    state.sessionRecoveryState = parsed.recoveryState;
                    state.sessionHandId = parsed.handId;
                    state.sessionStatus = parsed.status;
                    state.sessionCheckpoints = parsed.checkpoints;
                    state.sessionError = null;
                } else {
                    state.sessionId = sid;
                    state.sessionStateKind = "error";
                    state.sessionRecoveryState = null;
                    state.sessionHandId = null;
                    state.sessionStatus = null;
                    state.sessionCheckpoints = [];
                    state.sessionError = "Malformed session checkpoint response";
                }
            } else {
                state.sessionId = sid;
                state.sessionStateKind = "error";
                state.sessionRecoveryState = null;
                state.sessionHandId = null;
                state.sessionStatus = null;
                state.sessionCheckpoints = [];
                state.sessionError =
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
                state.setupLoaded = true;
                state.profile = setupRes.json.durability_profile || "local";
                const bd = setupRes.json.backup_dir || "";
                if (state.backupDir !== bd) {
                    state.backupDir = bd;
                    backupDirEditor.SetText(bd);
                }
            }
            if (nodesRes && nodesRes.ok && Array.isArray(nodesRes.json)) {
                state.nodes = nodesRes.json;
                state.nodesLoaded = true;
                state.nodesError = null;
            } else {
                state.nodesError =
                    (nodesRes && (nodesRes.error || nodesRes.text)) || "Nodes request failed";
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

    function connectRecoveryRefreshEvent(prefix) {
        if (!Server || typeof Server.OnEvent !== "function") return;
        const sig = Server.OnEvent(prefix);
        if (!sig || typeof sig.Connect !== "function") return;
        sig.Connect((ev) => {
            if (!Server.IsLive()) return;
            const routedSid = currentRoutedId();
            if (!routedSid) return;
            const data = ev && ev.data && typeof ev.data === "object" ? ev.data : ev;
            const evSid =
                (data && typeof data.sessionID === "string" && data.sessionID) ||
                (data && typeof data.session_id === "string" && data.session_id) ||
                null;
            if (evSid && evSid !== routedSid) return;
            refreshCheckpoints(routedSid);
        });
    }
    connectRecoveryRefreshEvent("suspenders.recovery.");
    connectRecoveryRefreshEvent("session.execution.");

    Server.Connected.Connect((up) => {
        if (up) {
            refreshAll();
        } else {
            globalRefreshSeq += 1;
            checkpointRefreshSeq += 1;
            state.durability = null;
            state.durabilityError = null;
            state.setup = null;
            state.setupLoaded = false;
            state.nodes = [];
            state.nodesLoaded = false;
            state.nodesError = null;
            state.sessionId = null;
            state.sessionStateKind = "loading";
            state.sessionRecoveryState = null;
            state.sessionHandId = null;
            state.sessionStatus = null;
            state.sessionCheckpoints = [];
            state.sessionError = null;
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
            } else {
                Toast.Error(
                    I18n.T("toast.checkpoint.err"),
                    (res && (res.error || res.text)) || "Request failed"
                );
            }
            refreshAll();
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
            const open = Popover.IsOpen("hands");
            const sid = props && props.sessionId ? props.sessionId : null;
            const pill = resolvePill(sid, open);
            const version = `${changed.Version()}:${pill.text}:${pill.variant}:${open}:${Theme.Current().id}:${Theme.IsDark()}`;
            return view.Memo(`suspenders-pill-${sid || ""}`, version, () =>
                ui.button({
                    key: "suspenders-hands-trigger",
                    text: pill.text,
                    variant: pill.variant,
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
            const sid = props && props.sessionId ? props.sessionId : null;
            const recovery = resolveSessionRecovery(sid);
            const deploy = deploymentDegradedHands();
            const setup = state.setup;
            const dReport = extractDurabilityReport(state.durability);
            const profile =
                (dReport && dReport.profile) ||
                (setup && setup.durability_profile) ||
                "local";

            const children = [
                ui.text(I18n.T("popover.title"), {
                    size: 13,
                    weight: "semibold",
                    color: "text-chrome",
                }),
            ];

            // 1. Routed session recovery state (reason or last recoverable point over raw counts).
            if (recovery.kind === "healthy") {
                children.push(
                    ui.text("Session recovery: Healthy", {
                        size: 12,
                        weight: "semibold",
                        color: "status-success",
                    })
                );
                const ts = formatCheckpointTimestamp(recovery.latestCapturedAtMs);
                const cpDesc = recovery.latestCheckpointId
                    ? ts
                        ? `Last recoverable: ${recovery.latestCheckpointId} (${ts})`
                        : `Last recoverable: ${recovery.latestCheckpointId}`
                    : "Last recoverable: committed";
                children.push(ui.text(cpDesc, { size: 12, color: "text-muted", wrap: true }));
            } else if (recovery.kind === "unprotected_pending") {
                const heading = recovery.uploadInFlight
                    ? "Session recovery: Unprotected (first capture in progress)"
                    : "Session recovery: Unprotected (first capture pending)";
                children.push(
                    ui.text(heading, {
                        size: 12,
                        weight: "semibold",
                        color: "status-warning",
                        wrap: true,
                    })
                );
                children.push(
                    ui.text(`Reason: ${recovery.reason}`, {
                        size: 12,
                        color: "text-muted",
                        wrap: true,
                    })
                );
                children.push(
                    ui.text("Last recoverable: none (no committed checkpoint yet)", {
                        size: 12,
                        color: "text-muted",
                        wrap: true,
                    })
                );
            } else if (recovery.kind === "unprotected_failed") {
                children.push(
                    ui.text("Session recovery: Unprotected (capture failed)", {
                        size: 12,
                        weight: "semibold",
                        color: "status-danger",
                        wrap: true,
                    })
                );
                children.push(
                    ui.text(`Reason: ${recovery.reason}`, {
                        size: 12,
                        color: "status-danger",
                        wrap: true,
                    })
                );
                children.push(
                    ui.text("Last recoverable: none (no committed checkpoint yet)", {
                        size: 12,
                        color: "text-muted",
                        wrap: true,
                    })
                );
            } else if (recovery.kind === "degraded") {
                children.push(
                    ui.text("Session recovery: Degraded", {
                        size: 12,
                        weight: "semibold",
                        color: "status-danger",
                    })
                );
                children.push(
                    ui.text(`Reason: ${recovery.reason}`, {
                        size: 12,
                        color: "status-danger",
                        wrap: true,
                    })
                );
                const ts = formatCheckpointTimestamp(recovery.latestCapturedAtMs);
                const lastLine = recovery.latestCheckpointId
                    ? ts
                        ? `Last recoverable: ${recovery.latestCheckpointId} (${ts})`
                        : `Last recoverable: ${recovery.latestCheckpointId}`
                    : "Last recoverable: none (no committed checkpoint yet)";
                children.push(ui.text(lastLine, { size: 12, color: "text-muted", wrap: true }));
            } else if (recovery.kind === "no_hand") {
                children.push(
                    ui.text("Session recovery: No active Hand", {
                        size: 12,
                        weight: "semibold",
                        color: "text-muted",
                    })
                );
                children.push(
                    ui.text(recovery.reason, { size: 12, color: "text-muted", wrap: true })
                );
            } else if (recovery.kind === "unavailable") {
                children.push(
                    ui.text("Session recovery: Unavailable (refresh failed)", {
                        size: 12,
                        weight: "semibold",
                        color: "status-danger",
                        wrap: true,
                    })
                );
                children.push(
                    ui.text(`Error: ${recovery.reason}`, {
                        size: 12,
                        color: "status-danger",
                        wrap: true,
                    })
                );
            } else if (recovery.kind === "loading") {
                children.push(
                    ui.text("Session recovery: Checking...", { size: 12, color: "text-muted" })
                );
            }

            // 2. Truthful placement (never inferred as local from Brain's local msb check).
            children.push(
                ui.text(describeSessionPlacement(recovery), {
                    size: 12,
                    color: "text-muted",
                    wrap: true,
                })
            );

            // 3. Deployment-level context & separate genuine deployment alerts.
            const profileColor = deploy.count > 0 ? "status-danger" : "text-muted";
            children.push(ui.text(`Profile: ${profile}`, { size: 12, color: profileColor }));
            children.push(
                ui.text(describeBrainMicroVmLine(), {
                    size: 12,
                    color: "text-muted",
                    wrap: true,
                })
            );
            const nodesLine = state.nodesError
                ? `Connected nodes: unavailable (${state.nodesError})`
                : `Connected nodes: ${state.nodes.length}`;
            children.push(ui.text(nodesLine, { size: 12, color: "text-muted", wrap: true }));

            const otherDegraded = deploy.hands.filter((h) => {
                if (!h) return false;
                if (recovery.handId && h.hand_id === recovery.handId) return false;
                if (recovery.sessionId && h.session_id === recovery.sessionId) return false;
                return true;
            });
            if (deploy.count > 0 && recovery.kind !== "degraded") {
                const countForMsg = otherDegraded.length > 0 ? otherDegraded.length : deploy.count;
                children.push(
                    ui.text(
                        `Deployment alert: ${countForMsg} degraded ${countForMsg === 1 ? "Hand" : "Hands"}`,
                        {
                            size: 12,
                            color: "status-danger",
                            wrap: true,
                        }
                    )
                );
            }
            if (state.durabilityError) {
                children.push(
                    ui.text(`Durability refresh failed: ${state.durabilityError}`, {
                        size: 12,
                        color: "status-danger",
                        wrap: true,
                    })
                );
            }

            const checkpointDisabled =
                state.busy || recovery.kind === "no_hand" || recovery.kind === "no_session";
            children.push(
                ui.row({ gap: 6, pt: 4 }, [
                    ui.button({
                        key: "suspenders-btn-cp",
                        text: I18n.T("popover.checkpoint"),
                        variant: "neutral",
                        size: "small",
                        disabled: checkpointDisabled,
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
                    w: 340,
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
            const msbLine = describeBrainMicroVmLine();
            const remoteNodesLine = state.nodesError
                ? `Remote Nodes connected: unavailable (${state.nodesError})`
                : `Remote Nodes connected: ${state.nodes.length}`;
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
                        ui.text(msbLine, { size: 12, color: "text-muted", wrap: true }),
                        ui.text(remoteNodesLine, { size: 12, color: "text-muted", wrap: true }),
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
