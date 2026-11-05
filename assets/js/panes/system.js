/**
 * panels/system.js — System Warnings Panel
 *
 * Responsibilities:
 *  - Scrollable warnings log (from MQTT warning topics)
 *  - Zone heartbeat status bar (per room.json → system.watchZones)
 *  - Auto-expires warnings older than 10 minutes
 *
 * Reads from: PxD.config.system
 * Subscribes to: system.warningTopics[], each watchZone.topic
 */
(function () {
    'use strict';

    var _config = null;
    var _topicRoot = '';
    var _root = null;

    var _warnings = [];           // [{ msg, ts }]
    var _zoneLastSeen = {};       // zoneId → timestamp
    var _zonePayload = {};        // zoneId → last state message
    var _zoneTimers = {};         // zoneId → setInterval id
    var _cleanupTimer = null;

    // ── Helpers ────────────────────────────────────────────────────────────
    function topic(suffix, override) {
        return override || (_topicRoot + '/' + suffix);
    }

    // ── Warnings ───────────────────────────────────────────────────────────
    function addWarning(msg) {
        var now = Date.now();
        _warnings.push({ msg: msg, ts: now });
        if (_warnings.length > 200) _warnings = _warnings.slice(-200);
        renderWarnings();
    }

    function expireWarnings() {
        var cutoff = Date.now() - 600000; // 10 minutes
        _warnings = _warnings.filter(function (w) { return w.ts > cutoff; });
        renderWarnings();
    }

    function formatTimePrefix() {
        // Use game state time if available (set by game-control panel via shared state)
        return '';
    }

    function renderWarnings() {
        var box = _root && _root.querySelector('#pageWarnings');
        if (!box) return;
        var active = _warnings.filter(function (w) { return (Date.now() - w.ts) < 600000; });
        if (active.length === 0) {
            box.innerHTML = '<div class="text-muted">No warnings</div>';
            box.style.backgroundColor = '';
            box.style.color = '';
        } else {
            box.innerHTML = active.map(function (w) { return '<div>' + w.msg + '</div>'; }).join('');
            box.style.backgroundColor = (getComputedStyle(document.documentElement).getPropertyValue('--pxd-warnings-active-bg').trim() || '#fff3b0');
            box.style.color = (getComputedStyle(document.documentElement).getPropertyValue('--pxd-warnings-active-ink').trim() || '#222');
        }
    }

    // ── Zone heartbeat rendering ───────────────────────────────────────────
    // kind: 'up' (heartbeat, powered on), 'off' (heartbeat, powered off), 'down' (no heartbeat)
    function zoneKindColor(kind) {
        var token = kind === 'up' ? '--pxd-zone-up' : '--pxd-zone-down';
        var fallback = kind === 'up' ? '#321111' : '#ffff00';
        return (getComputedStyle(document.documentElement).getPropertyValue(token).trim() || fallback);
    }

    function zoneKindText(zone, kind) {
        if (kind === 'up') return zone.upText || (zone.label + ' Connected');
        if (kind === 'off') return zone.offText || (zone.label + ' Off');
        return zone.downText || (zone.label + ' Disconnected');
    }

    // A zone with offText (the TV) is off when PFx reports the screen asleep.
    function zoneIsOff(zone, payload) {
        if (!zone.offText || !payload || typeof payload !== 'object') return false;
        var current = payload.current_state;
        if (current && current.screenAwake === false) return true;
        if (payload.screenAwake === false) return true;
        if (payload.status === 'screen_asleep') return true;
        if (current && current.status === 'screen_asleep') return true;
        return false;
    }

    function renderZoneStatus(zone, kind) {
        var bar = _root && _root.querySelector('#pfxWarnings');
        if (!bar) return;
        var el = bar.querySelector('[data-zone="' + zone.id + '"]');
        if (!el) return;
        el.style.color = zoneKindColor(kind);
        el.style.fontWeight = kind === 'up' ? '600' : '700';
        el.textContent = zoneKindText(zone, kind);
    }

    // ── Build warning handler for a topic pattern ──────────────────────────
    function makeWarningHandler(timePrefix) {
        return function (payload) {
            var messages = [];
            if (Array.isArray(payload)) {
                payload.forEach(function (p) {
                    if (p && p.message) messages.push(p.message);
                    else if (p && p.data && p.data.message) messages.push(p.data.message);
                    else if (p && p.warning) messages.push(p.warning);
                    else messages.push(JSON.stringify(p));
                });
            } else if (payload && typeof payload === 'object') {
                if (payload.message) messages.push(payload.message);
                else if (payload.data && payload.data.message) messages.push(payload.data.message);
                else if (payload.warning) messages.push(payload.warning);
                else messages.push(JSON.stringify(payload));
            } else if (typeof payload === 'string') {
                messages.push(payload);
            }
            messages.forEach(function (m) { addWarning(m); });
        };
    }

    // ── Build heartbeat handler for a watch zone ───────────────────────────
    function makeZoneHandler(zone) {
        return function (payload) {
            _zoneLastSeen[zone.id] = Date.now();
            _zonePayload[zone.id] = payload;
            renderZoneStatus(zone, zoneIsOff(zone, payload) ? 'off' : 'up');
        };
    }

    // ── Build warning bar HTML ─────────────────────────────────────────────
    function buildZoneBadges(watchZones) {
        return watchZones.map(function (z) {
            var text = z.downText || (z.label + ' Disconnected');
            return '<span data-zone="' + z.id + '" style="color:var(--pxd-zone-down, #ffff00);font-weight:700;">' + text + '</span>';
        }).join('');
    }

    // ── HTML template ──────────────────────────────────────────────────────
    function buildHTML(watchZones) {
        return '<section class="panel panel-system">' +
            '<div class="panel-header panel-header-tight">' +
                '<h2 class="panel-title">System Warnings</h2>' +
            '</div>' +
            '<div class="page-warnings" id="pageWarnings" role="status" aria-live="polite">' +
                '<div class="text-muted">No warnings</div>' +
            '</div>' +
            '<div id="pfxWarnings" class="pfx-warning-bar">' +
                buildZoneBadges(watchZones) +
            '</div>' +
        '</section>';
    }

    // ── panel.mount ────────────────────────────────────────────────────────
    function mount(slotEl) {
        var cfg = PxD.config;
        _config = cfg.system || {};
        _topicRoot = cfg.topicRoot || '';

        var watchZones = _config.watchZones || [];
        _root = slotEl;
        slotEl.innerHTML = buildHTML(watchZones);

        // Subscribe to warning topics
        var warnTopics = _config.warningTopics || [
            _topicRoot + '/warnings',
            _topicRoot + '/+/warnings',
            'paradox/+/system/alerts'
        ];
        var handler = makeWarningHandler();
        warnTopics.forEach(function (t) {
            PxD.mqtt.subscribe(t, handler);
        });

        // Subscribe to each watch zone topic and start heartbeat timer
        watchZones.forEach(function (zone) {
            _zoneLastSeen[zone.id] = 0;
            PxD.mqtt.subscribe(zone.topic, makeZoneHandler(zone));

            // Heartbeat watchdog for this zone
            var timeoutMs = zone.timeoutMs || 15000;
            _zoneTimers[zone.id] = setInterval(function () {
                var seen = _zoneLastSeen[zone.id];
                var fresh = seen > 0 && (Date.now() - seen) < timeoutMs;
                var kind = !fresh ? 'down' : (zoneIsOff(zone, _zonePayload[zone.id]) ? 'off' : 'up');
                renderZoneStatus(zone, kind);
            }, 1000);
        });

        // Periodic warning expiry
        _cleanupTimer = setInterval(expireWarnings, 60000);
    }

    function unmount() {
        Object.keys(_zoneTimers).forEach(function (id) { clearInterval(_zoneTimers[id]); });
        clearInterval(_cleanupTimer);
        _zoneTimers = {};
    }

    PxD.panes.registerType('system', function factory(config, ctx) {
        return { mount: mount, unmount: unmount };
    });
})();
