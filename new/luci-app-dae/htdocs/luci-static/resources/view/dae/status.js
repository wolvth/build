"require ui";
"require rpc";
"require fs";
"require baseclass";

const NAME = "dae";

var getInitStatus = rpc.declare({
	object: "luci." + NAME,
	method: "getInitStatus",
	params: ["name"],
});

var checkKernelCompat = rpc.declare({
	object: "luci." + NAME,
	method: "checkKernelCompat",
});

var getProcessStats = rpc.declare({
	object: "luci." + NAME,
	method: "getProcessStats",
});

var _setInitAction = rpc.declare({
	object: "luci." + NAME,
	method: "setInitAction",
	params: ["name", "action"],
});

// ── 服务控制行 / 开机自启拨杆样式 ─────────────────────────────
const SWITCH_CSS = '\
.dae-ctrl { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }\
.dae-ctrl .btn, .dae-ctrl .cbi-button { margin: 0; }\
.dae-sep { width: 1px; align-self: stretch; min-height: 20px; background: currentColor; opacity: .15; }\
.dae-auto { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; font-size: .95em; line-height: 1; margin: 0; }\
.dae-switch { position: relative; display: inline-block; width: 40px; height: 20px; flex: none; }\
.dae-switch-input { position: absolute; top: 0; left: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; z-index: 1; }\
.dae-switch-slider { position: absolute; top: 0; left: 0; right: 0; bottom: 0; background: #b0b0b0; border-radius: 20px; transition: background .2s; pointer-events: none; }\
.dae-switch-slider:before { content: ""; position: absolute; left: 2px; top: 2px; width: 16px; height: 16px; background: #fff; border-radius: 50%; box-shadow: 0 1px 2px rgba(0,0,0,.35); transition: transform .2s; }\
.dae-switch-input:checked + .dae-switch-slider { background: #2e7d32; }\
.dae-switch-input:checked + .dae-switch-slider:before { transform: translateX(20px); }\
.dae-switch-input:disabled + .dae-switch-slider { opacity: .5; }\
.dae-switch-text { white-space: nowrap; }\
';

// ── "已保存未生效"角标 ────────────────────────────────────────
var _dirtyEl = null;
function setConfigDirty(v) {
	if (!_dirtyEl) return;
	_dirtyEl.style.display = v ? "" : "none";
}

// 状态行与按钮的统一出口：页面加载、轮询、操作完成都走这里
var _runStateEl = null;
var _ctrls = null;
var _lastRunning = false;   // 最近一次确认的状态，看门狗超时时用来恢复按钮
var _busy = false;          // 有操作在飞：按钮归 setBusy 独占，轮询不许插手
function setRunState(running) {
	_lastRunning = !!running;
	if (_runStateEl) {
		_runStateEl.textContent = running ? _("Running") : _("Inactive");
		_runStateEl.style.color = running ? "green" : "red";
	}
	if (_ctrls && !_busy) {
		_ctrls.start.disabled   = !!running;
		_ctrls.restart.disabled = false;   // 重启任何时候都能点，不然失败一次就永久灰着
		_ctrls.stop.disabled    = !running;
		_ctrls.reload.disabled  = !running;
	}
}

// 操作进行中的内联提示。不用全屏 modal：start 要跑一遍 dae validate（1~3 秒），
// 遮罩像卡死。BUSY_TIMEOUT_MS 是看门狗，rpcd 不返回时强制放开按钮。
var _busyEl = null;
var _busyTimer = null;
var BUSY_TIMEOUT_MS = 30000;

function setBusy(text) {
	if (_busyTimer) { clearTimeout(_busyTimer); _busyTimer = null; }
	if (!_busyEl) return;

	_busy = !!text;
	_busyEl.textContent = text || "";
	_busyEl.style.display = text ? "" : "none";

	// 四个按钮全灰：只灰被点的那一个，点 Restart 时 Stop 还能按，请求会叠在一起。
	// setRunState 见到 _busy 就不碰按钮，不会把它们重新点亮。
	if (_ctrls && text) {
		_ctrls.start.disabled   = true;
		_ctrls.restart.disabled = true;
		_ctrls.stop.disabled    = true;
		_ctrls.reload.disabled  = true;
	}

	if (!text) { setRunState(_lastRunning); return; }

	_busyTimer = trackTimer(setTimeout(function() {
		_busyTimer = null;
		setBusy("");
		setRunState(_lastRunning);
		ui.addTimeLimitedNotification(null,
			E("p", _("The request timed out — reload the page to check the service state.")),
			8000, "warning");
	}, BUSY_TIMEOUT_MS));
}

// 版本号行：更新二进制后就地刷新，不用整页 reload
var _versionEl = null;
function updateVersionLine(ver) {
	if (!_versionEl) return;
	_versionEl.textContent = ver
		? (NAME + " " + ver)
		: (NAME + " \u2014 " + _("not installed or not found"));
}

var RPC = {
	listeners: [],
	on: function(event, callback) {
		var pair = { event: event, callback: callback };
		this.listeners.push(pair);
		return function() {
			this.listeners = this.listeners.filter(function(l) { return l !== pair; });
		}.bind(this);
	},
	emit: function(event, data) {
		this.listeners.forEach(function(l) {
			if (l.event === event) l.callback(data);
		});
	},
	setInitAction: function(name, action) {
		var self = this;
		_setInitAction(name, action).then(function(result) {
			self.emit("setInitAction", { result: result, action: action });
		}).catch(function() {
			self.emit("setInitAction", { timeout: true, rpcError: true, action: action });
		});
	},
};

// 定时器登记：页面卸载时统一清理
var _timers = [];
function trackTimer(t) { _timers.push(t); return t; }
function clearAllTimers() {
	_timers.forEach(function(t) {
		clearTimeout(t);
		clearInterval(t);
	});
	_timers = [];
}
window.addEventListener("beforeunload", clearAllTimers);

// 每个更新锁第一次被观察到的时刻：超时后接上轮询时接着累计，不从 0:00 重来
var _updateStartedAt = {};

// 每个更新锁当前活跃的轮询器（lockField → stopPolling）。
// 同一锁重复 startPolling 之前先停旧的，否则"超时→再点更新"会叠出两份轮询，
// 结束时弹两次通知。
var _updatePoller = {};

// 停服后确认进程真的没了：最多 3 次（0.5s / 1.5s / 2.5s）。
// 回调参数 true=确认停了，false=还在退（实测本机 0.82s 翻转，余量够）。
function waitUntilStopped(callback) {
	var maxAttempts = 3;
	var attempt = 0;
	function check() {
		attempt++;
		L.resolveDefault(getInitStatus(NAME), {}).then(function(data) {
			var running = (data && data[NAME] && data[NAME].running) === true;
			if (!running || attempt >= maxAttempts) {
				callback(!running);
			} else {
				trackTimer(setTimeout(check, 1000));
			}
		}).catch(function() {
			if (attempt < maxAttempts) trackTimer(setTimeout(check, 1000));
			else callback(false);
		});
	}
	trackTimer(setTimeout(check, 500));
}

// 启动后确认进程真的在跑。
// 不能看 init 脚本的返回值：rc.common 的 start() 用 if 包住 start_service，
// 里面的 return 1 被吞掉（条件假且无 else → 整体 0），所以永远返回成功。
// ubus 返回时 validate 和 procd 拉起都已完成，查一次基本能定论，再补 1 秒复查。
function confirmRunning(callback) {
	function once(cb) {
		L.resolveDefault(getInitStatus(NAME), {}).then(function(d) {
			var st = d && d[NAME];
			cb(st || null);
		}).catch(function() { cb(null); });
	}
	once(function(st) {
		// 状态拿不到：返回 st=null 让上层恢复按钮、别误报成败
		if (st === null) { callback(true, null); return; }
		// 统一隔 1 秒再复查一次：给"秒崩"留暴露窗口（与上面注释一致）
		trackTimer(setTimeout(function() {
			once(function(st2) {
				if (st2 === null) { callback(true, null); return; }
				callback(!!st2.running, st2);
			});
		}, 1000));
	});
}

// ── 启动/重启失败：把原因留在屏幕上 ──────────────────────────
// START_FAIL_LINES：弹窗里显示的日志行数（取尾部，最新的在最上面）
var START_FAIL_LINES = 12;

function showStartFailure(action) {
	return fs.read_direct('/var/log/dae/dae.log').catch(function() { return ''; }).then(function(txt) {
		// 只取尾部、最新的一行在最上面：启动失败真正有用的一般就是最后一条
		var lines = (txt || '').replace(/\u0000+/g, '').split('\n')
			.filter(function(l) { return l.trim() !== ''; });
		var snippet = lines.slice(-START_FAIL_LINES).reverse().join('\n');

		setRunState(false);   // 关掉弹窗后状态也不能还写着 Running

		ui.showModal(action === 'restart' ? _('Restart failed') : _('Start failed'), [
			E('p', {}, _('%s did not enter the running state. A conflicting service (e.g. honk) or an invalid config may be the cause.').format(NAME)),
			snippet
				? E('div', {}, [
					E('div', { style: 'font-size:.85em;color:var(--color-text-secondary,#888);margin-top:6px' },
						_('Last %s log lines, newest first — the full log is on the Log tab.').format(START_FAIL_LINES)),
					E('pre', {
						style: 'max-height:40vh;overflow:auto;font-size:.85em;white-space:pre-wrap;' +
						       'background:rgba(127,127,127,.12);padding:8px;border-radius:4px;margin:8px 0'
					}, [snippet])
				])
				: E('p', {}, _('No log output.')),
			E('div', { class: 'right' }, [
				E('button', { class: 'btn cbi-button cbi-button-action', click: ui.hideModal }, _('Close'))
			])
		]);
	});
}

RPC.on("setInitAction", function(reply) {
	var action = reply && reply.action;

	if (action === "start" || action === "restart") {
		// 不看 reply.result（init 永远返回 0，见 confirmRunning），只认进程
		confirmRunning(function(ok, st) {
			setBusy("");
			// st 为 null = 状态拿不到（rpc 抖动）。既不报失败也不写 Running，
			// 恢复成操作前的样子 —— 不恢复的话按钮会一直灰着。
			if (st === null) {
				setRunState(_lastRunning);
				ui.addTimeLimitedNotification(null,
					E("p", _("Could not confirm the dae state — reload the page to check.")), 8000, "warning");
				return;
			}
			if (ok) {
				applyRunning(true, st);   // 就地更新（含版本号），不整页 reload
				if (!reply.rpcError) {
					setConfigDirty(false);    // 正常确认在跑才清"未应用"角标
				} else {
					// RPC 本身报错/超时：进程可能还是旧实例，保留"未生效"角标并明确提示
					ui.addTimeLimitedNotification(null,
						E("p", _('Request not confirmed — configuration may not be applied yet.')), 8000, "warning");
				}
				return;
			}
			showStartFailure(action);   // honk 冲突 / uci 禁用 / validate 不过 / 秒崩
		});
		return;
	}

	if (action === "stop") {
		// 只有确认停了才切 Inactive；没确认就保持 Running —— 那是事实，不是猜测。
		waitUntilStopped(function(stopped) {
			setBusy("");               // 清 busy 并按 _lastRunning 还原按钮
			if (stopped) {
				applyRunning(false);   // 真停了：切 Inactive，停掉采样
				return;
			}
			// 假停（还在退）：保住采样，它会在进程真死后的下一个 3 秒 tick 收尾
			if (statsPoller.el && !statsPoller.timer)
				statsPoller.start(statsPoller.el);
			ui.addTimeLimitedNotification(null,
				E("p", _("%s is still shutting down — the status will update automatically.").format(NAME)),
				5000, "info");
		});
		return;
	}

	// enable / disable / set_channel / reload_config：控件本身已经反映新状态，无需刷新
	setBusy("");
});

// ── 资源监控（内联到运行状态后面） ───────────────────────────
var statsPoller = {
	timer: null,
	el: null,
	prev: null,
	gen: 0,

	start: function(el) {
		this.stop();
		this.el = el;
		this.prev = null;
		var self = this;

		function tick() {
			// 页面在后台标签页时不采样，省掉路由器的 fork
			if (document.hidden) return;
			var g = self.gen;
			L.resolveDefault(getProcessStats(), {}).then(function(data) {
				// 采样器已停或已重启后的旧响应直接丢弃，免得把已停服务改回 Running
				if (g !== self.gen) return;
				self.update(data);
			});
		}
		tick();
		this.timer = setInterval(tick, 3000);
		trackTimer(this.timer);
	},

	stop: function() {
		this.gen++;
		if (this.timer) { clearInterval(this.timer); this.timer = null; }
	},

	update: function(s) {
		if (!this.el) return;
		// rpc 抖动（返回空对象）时保持现状，别把状态行误改成 Inactive
		if (!s || typeof s.running === "undefined") return;

		var running = (s.running === true || s.running === 1);
		setRunState(running);

		if (!running) {
			this.el.textContent = '';
			this.prev = null;
			this.stop();   // 已停就别再每 3 秒问一次，重新 Start 时 applyRunning 会拉起来
			return;
		}

		var cpu_percent = "0.0";
		if (this.prev && s.utime) {
			var delta_cpu = (parseInt(s.utime) + parseInt(s.stime)) - (parseInt(this.prev.utime) + parseInt(this.prev.stime));
			var delta_time = (parseFloat(s.system_uptime) - parseFloat(this.prev.system_uptime)) * parseInt(s.clk_tck);

			// 与 top/htop 同口径：100% = 占满一个核，多线程可以超过 100%
			if (delta_time > 0) {
				var pct = delta_cpu * 100 / delta_time;
				if (!isFinite(pct) || pct < 0) pct = 0;
				cpu_percent = pct.toFixed(1);
			}
		}
		this.prev = s;

		var cpu = cpu_percent + '%';
		var rss = formatMem(s.mem_rss_kb, s.mem_rss_mb);
		var threads = _("%s threads").format(s.threads || '0');
		var uptime = s.uptime || '-';

		this.el.innerHTML = '  |  CPU <b style="color:#3498db" title="' +
			_('100% = one CPU core') + '">' + cpu + '</b>' +
			'  |  RSS <b style="color:#e67e22">' + rss + '</b>' +
			'  |  <b style>' + threads + '</b>' +
			'  |  <b style="color:#9b59b6">' + uptime + '</b>';
	}
};

// 就地切换运行状态，不整页 reload。st 是 confirmRunning 顺带回来的状态，
// 顺手把版本号也刷新（后端有 mtime 缓存，取一次只是一次 cat）。
function applyRunning(running, st) {
	setRunState(running);
	if (running) {
		if (statsPoller.el) statsPoller.start(statsPoller.el);
	} else {
		statsPoller.stop();
		if (statsPoller.el) statsPoller.el.textContent = '';
	}
	if (st) updateVersionLine(st.version);
}

function formatMem(kb, mb) {
	// parseFloat：mb 可能是 0.5，parseInt 会截成 0 而误走 KB 分支
	if (mb && parseFloat(mb) > 0) return mb + ' MB';
	if (kb && parseInt(kb) > 0) return kb + ' KB';
	return '0 MB';
}

// ── 主渲染 ────────────────────────────────────────────────────
var statusWidget = baseclass.extend({
	render: function() {
		// 区分"调用失败"和"字段为空"：resolveDefault 会把错误吞成 {}，
		// 那样后端挂了会显示成"没装 dae"
		function settle(promise) {
			return promise.then(
				function(value) { return { ok: true, value: value }; },
				function(err) { return { ok: false, error: (err && err.message) || String(err) }; }
			);
		}

		var self = this;
		return Promise.all([
			settle(getInitStatus(NAME)),
			settle(checkKernelCompat()),
		]).then(function(res) {
			var statusRes = res[0];
			var compatRes = res[1];

			if (!statusRes.ok) {
				return E('div', { class: 'cbi-map' }, [
					E('h2', {}, _('dae')),
					E('div', { class: 'alert-message error' }, [
						E('p', {}, [_('Cannot reach the dae backend (luci.dae): %s').format(statusRes.error)]),
						E('p', {}, _('Check that /usr/libexec/rpcd/luci.dae is executable (chmod 755), then run "/etc/init.d/rpcd reload".')),
					]),
				]);
			}

			var s = (statusRes.value && statusRes.value[NAME]) || { version: null, enabled: null, running: null };
			self._apiEnabled = !!s.api_enabled;
			var k = (compatRes.ok && compatRes.value) || {};

			// ── Status ────────────────────────────────────────────
			var versionEl = E("div", {
				style: "font-size:.9em;color:var(--color-text-secondary, #888);margin-bottom:2px"
			}, s.version
				? (NAME + " " + s.version)
				: (NAME + " \u2014 " + _("not installed or not found")));
			_versionEl = versionEl;

			var runStateEl = s.running
				? E("span", { style: "color:green" }, _("Running"))
				: E("span", { style: "color:red"  }, _("Inactive"));
			_runStateEl = runStateEl;
			_lastRunning = !!s.running;

			var statsInline = E("span", { style: "font-size:.85em;color:var(--color-text-secondary, #888)" }, "");
			// 不管当前是否在跑都记住这个节点：停着加载时点 Start 成功，
			// 要靠它把采样挂上去（applyRunning → statsPoller.start）
			statsPoller.el = statsInline;
			if (s.running) statsPoller.start(statsInline);

			// 操作进行中的内联提示
			var busyEl = E("span", {
				style: "display:none;margin-left:8px;font-size:.85em;color:#e67e22"
			}, "");
			_busyEl = busyEl;

			// 保存了但还没 Reload/Restart 时的小角标
			var dirtyEl = E("span", {
				style: "display:none;margin-left:8px;font-size:.85em;color:#d33"
			}, "\u25cf " + _("config saved, not applied"));
			_dirtyEl = dirtyEl;

			var statusFieldChildren = [
				versionEl,
				E("div", {}, [runStateEl, dirtyEl, busyEl, statsInline]),
			];

			var statusDiv = E("div", { class: "cbi-value" }, [
				E("label", { class: "cbi-value-title" }, _("Service Status")),
				E("div", { class: "cbi-value-field" }, statusFieldChildren),
			]);

			// ── Compatibility ────────────────────────────────────
			var errors   = [];
			var warnings = [];

			if (k.kernel_version) {
				if (!k.kernel_version_ok)
					errors.push(_("kernel >= 5.17 required (current: %s)").format(k.kernel_version));

				var required = {
					"BPF_SYSCALL":     _("BPF syscall (/sys/fs/bpf)"),
					"DEBUG_INFO_BTF":  _("BTF support (/sys/kernel/btf/vmlinux)"),
					"NET_CLS_BPF":     _("cls_bpf module"),
					"NET_SCH_INGRESS": _("sch_ingress module"),
					"CGROUPS":         _("cgroup v2"),
					"KPROBES":         _("kprobes"),
				};
				Object.keys(required).forEach(function(key) {
					if (k[key] === 0) errors.push(required[key]);
				});

				var kmods = {
					"kmod_veth":             "kmod-veth",
					"kmod_sched_core":       "kmod-sched-core",
					"kmod_sched_bpf":        "kmod-sched-bpf",
					"kmod_xdp_sockets_diag": "kmod-xdp-sockets-diag",
					"kmod_nft_bridge":       "kmod-nft-bridge",
				};
				Object.keys(kmods).forEach(function(key) {
					if (k[key] === 0) warnings.push(_("Missing module: %s").format(kmods[key]));
				});

				if (k.ip_forward === false)
					warnings.push(_("IP forwarding disabled (net.ipv4.ip_forward=0)"));
				if (k.nft === false)
					warnings.push(_("nftables (nft) not found"));
				var memMB = k.mem_free_kb ? Math.round(k.mem_free_kb / 1024) : null;
				if (memMB !== null && memMB < 150)
					warnings.push(_("Low memory: %s MB free (dae needs ~120 MB)").format(memMB));
			}

			var compatEl = null;
			if (k.kernel_version) {
				var fieldChildren = [];
				if (errors.length === 0 && warnings.length === 0) {
					fieldChildren.push(E("span", { style: "color:green" },
						"\u2713 " + _("Compatible") + " (" + k.kernel_version + ")"));
				} else {
					if (errors.length > 0) {
						fieldChildren.push(E("details", {}, [
							E("summary", { style: "cursor:pointer;color:#e74c3c" },
								"\u2717 " + _("Incompatible") + " (" + k.kernel_version + ") \u2014 " +
								errors.length + " " + _("issue(s)")),
							E("ul", { style: "margin:4px 0 0 16px;font-size:.85em;color:#e74c3c" },
								errors.map(function(e) { return E("li", {}, [e]); })),
						]));
					} else {
						fieldChildren.push(E("span", { style: "color:green" },
							"\u2713 " + _("Compatible") + " (" + k.kernel_version + ")"));
					}
					if (warnings.length > 0) {
						fieldChildren.push(E("details", { style: "margin-top:4px" }, [
							E("summary", { style: "cursor:pointer;color:#e67e22" },
								"\u26a0 " + _("Warnings") + " (" + warnings.length + ")"),
							E("ul", { style: "margin:4px 0 0 16px;font-size:.85em;color:#e67e22" },
								warnings.map(function(w) { return E("li", {}, [w]); })),
						]));
					}
				}
				compatEl = E("div", { class: "cbi-value" }, [
					E("label", { class: "cbi-value-title" }, _("Compatibility")),
					E("div", { class: "cbi-value-field" }, fieldChildren),
				]);
			}

			// ── Update channel selector ─────────────────────────
			var currentChannel = s.update_channel || "official";

			var channelOptions = [
				{ value: "official",    label: _("Official (GitHub Release)") },
				{ value: "action",      label: _("GitHub Actions") },
				{ value: "nightly",     label: _("Nightly build (GitHub)") },
			];

			var channelSelect = E("select", {
				class: "cbi-input-select",
				style: "width:165px;padding:4px 8px;border:1px solid #ccc;border-radius:4px;font-size:.9em;",
				change: function(ev) {
					// 防连点：请求期间禁用下拉框
					var sel = ev.target;
					var newChannel = sel.value;
					sel.disabled = true;
					_setInitAction(NAME, "set_channel:" + newChannel).then(function(res) {
						var ok = (res && typeof res === 'object') ? res.result : res;
						if (ok) {
							currentChannel = newChannel;
							ui.addTimeLimitedNotification(null,
								E("p", "\u2713 " + _("Update channel changed to: %s").format(newChannel)), 5000, "info");
						} else {
							sel.value = currentChannel;
							ui.addTimeLimitedNotification(null,
								E("p", "\u2717 " + _("Failed to change update channel")), 8000, "error");
						}
					}).catch(function() {
						sel.value = currentChannel;
						ui.addTimeLimitedNotification(null,
							E("p", "\u2717 " + _("Failed to change update channel")), 8000, "error");
					}).finally(function() {
						sel.disabled = false;
					});
				},
			}, channelOptions.map(function(opt) {
				return E("option", {
					value: opt.value,
					selected: opt.value === currentChannel ? "selected" : null,
				}, opt.label);
			}));

			var channelDiv = E("div", { class: "cbi-value" }, [
				E("label", { class: "cbi-value-title" }, _("Update Channel")),
				E("div", { class: "cbi-value-field" }, [channelSelect]),
			]);

			// 先声明：startPolling 的闭包要引用它
			var geoDateEl = E("span", { style: "font-size:.85em;color:#888" }, "");
			var geoTs = Math.min(s.geoip_mtime || 0, s.geosite_mtime || 0);
			if (geoTs) geoDateEl.textContent = _("Updated: %s").format(fmtDate(geoTs));

			function fmtDate(ts) {
 				if (!ts) return '-';
				var d = new Date(ts * 1000);
				return d.getFullYear() + "-" +
					String(d.getMonth()+1).padStart(2,"0") + "-" +
					String(d.getDate()).padStart(2,"0") + " " +
					String(d.getHours()).padStart(2,"0") + ":" +
					String(d.getMinutes()).padStart(2,"0");
			}

			// ── Update buttons ───────────────────────────────────
			// 轮询分两段：前 5 分钟每 3 秒（按钮保持"转"）；超时后按钮放开，
			// 降频为每 20 秒继续盯锁，直到更新真的结束 —— 成功/失败时照样弹结果，
			// 不会出现"按钮回来了、结果没来、原因不知道"。
			var POLL_FAST_MS = 3000;
			var POLL_SLOW_MS = 20000;
			var FAST_ATTEMPTS = 100;

			function startPolling(statusEl, btn, lockField, doneMsg) {
				if (!_updateStartedAt[lockField]) _updateStartedAt[lockField] = Date.now();
				var started = _updateStartedAt[lockField];
				var attempt = 0;
				var fastTimer = null;
				var slowTimer = null;
				var stopped = false;
				var inFlight = false;
				var staleField = lockField === "dae_updating" ? "dae_update_stale" : "geo_update_stale";

				function showElapsed(slow) {
					var sec = Math.floor((Date.now() - started) / 1000);
					statusEl.textContent = "\u00a0\u23f3 " +
						(slow ? _("Updating in background...") + " " : _("Updating...") + " ") +
						Math.floor(sec / 60) + ":" + ("0" + (sec % 60)).slice(-2);
				}

				function stopPolling(clearStart) {
					stopped = true;
					clearInterval(fastTimer);
					clearInterval(slowTimer);
					fastTimer = slowTimer = null;
					// 已被新轮询接管时只停自己的定时器，不动新轮询的按钮、文案和计时起点
					if (_updatePoller[lockField] !== stopPolling) return;
					if (clearStart) delete _updateStartedAt[lockField];
					btn.disabled = false;
					statusEl.textContent = "";
					_updatePoller[lockField] = null;
				}

				// 更新结束：统一收尾。除通知外还要就地刷新版本号/运行状态/采样器 ——
				// dae 更新会停服再启动，statsPoller 在停止时自停了，不在这里拉起来的话
				// 状态行会一直显示 Inactive，直到手动刷新页面。
				function finish(st) {
					stopPolling(true);
					var failedField = lockField === "dae_updating" ? "dae_update_failed" : "geo_update_failed";
					// 按后端两个独立失败字段同步角标：另一类仍失败时保留，本次新失败也补上
					syncFailBadge(!!st.dae_update_failed, !!st.geo_update_failed);
					if (st[failedField]) {
						ui.addTimeLimitedNotification(null,
							E("p", "\u2717 " + _("Update failed. Check /var/log/dae/dae.log")), 8000, "error");
						return;
					}
					if (lockField === "dae_updating") {
						updateVersionLine(st.version);
						if (typeof st.running !== "undefined") {
							setRunState(!!st.running);
							if (st.running && statsPoller.el && !statsPoller.timer)
								statsPoller.start(statsPoller.el);
						}
						ui.addTimeLimitedNotification(null,
							E("p", "\u2713 " + doneMsg + " \u2014 " + _("Reload the page to apply.")), 5000, "info");
					} else {
						var ts = Math.min(st.geoip_mtime || 0, st.geosite_mtime || 0);
						if (ts && geoDateEl) geoDateEl.textContent = _("Updated: %s").format(fmtDate(ts));
						ui.addTimeLimitedNotification(null, E("p", "\u2713 " + doneMsg), 5000, "info");
					}
				}

				function check(slow) {
					// 页面在后台标签页时不轮询；上一轮未返回不叠发，避免并发响应重复进 finish
					if (stopped || inFlight || document.hidden) return;
					inFlight = true;

					getInitStatus(NAME).then(function(d) {
						inFlight = false;
						if (stopped) return;
						var st = (d && d[NAME]) || {};

						// 后端判定"上次更新被中断"（锁在、进程没了）：既不算成功也不算失败，
						// 锁留给下次点更新时由后端接管清理。
						if (st[staleField]) {
							syncFailBadge(!!st.dae_update_failed, !!st.geo_update_failed);
							stopPolling(true);
							ui.addTimeLimitedNotification(null,
								E("p", "\u26a0 " + _("The last update was interrupted. Click the button again to retry.")), 8000, "warning");
							return;
						}

						if (!st[lockField]) {
							finish(st);
							return;
						}

						if (slow) return;

						if (attempt >= FAST_ATTEMPTS) {
							// 超过 5 分钟：按钮恢复可点，同时降频继续盯锁。
							// 再点更新会走后端的"已在更新中"分支接上轮询，不会重复下载。
							clearInterval(fastTimer);
							fastTimer = null;
							btn.disabled = false;
							showElapsed(true);
							ui.addTimeLimitedNotification(null,
								E("p", "\u26a0 " + _("The update is still running in the background \u2014 check /var/log/dae/dae.log if it does not finish.")), 8000, "warning");
							slowTimer = setInterval(function() { check(true); }, POLL_SLOW_MS);
							trackTimer(slowTimer);
						}
					}).catch(function() {
						inFlight = false;
						// 轮询本身失败（rpcd 抖动/掉线）：不据此判定结果，
						// 快慢两个阶段都继续等到拿到确定状态或页面关闭。
					});
				}

				// 同一锁已有轮询在跑（超时后又点了一次更新）：先停旧的，再接管
				if (_updatePoller[lockField]) _updatePoller[lockField](false);
				_updatePoller[lockField] = stopPolling;

				// 累计已超过 5 分钟的（后台模式里再点更新）：直接进慢速阶段，
				// 按钮保持可点 —— 否则点一下又重新灰 5 分钟，越点越糟。
				if (Date.now() - started >= FAST_ATTEMPTS * POLL_FAST_MS) {
					btn.disabled = false;
					showElapsed(true);
					slowTimer = setInterval(function() { check(true); }, POLL_SLOW_MS);
					trackTimer(slowTimer);
					return;
				}

				showElapsed(false);
				fastTimer = setInterval(function() {
					attempt++;
					showElapsed(false);
					check(false);
				}, POLL_FAST_MS);
				trackTimer(fastTimer);
			}

			function updBtn(label, action, lockField, active) {
				// 不留 margin：空 span 也会把按钮撑开，间距交给 flex 的 gap
				var statusEl = E("span", { style: "font-size:.85em;color:#888" }, "");
				var btn = E("button", {
					class: "btn cbi-button cbi-button-action",
					click: function() {
						btn.disabled = true;
						_setInitAction(NAME, action).then(function(res) {
							var ok = (res && typeof res === 'object') ? res.result : res;
							if (!ok) {
								// 已有更新在跑（界面超时后又点了一次）：接上轮询继续看，
								// 而不是只弹一句"正在进行中"就完事
								ui.addTimeLimitedNotification(null, E("p", _("Update is already in progress.")), 8000, "warning");
								startPolling(statusEl, btn, lockField,
									action === "update" ? _("dae updated") : _("Geo databases updated"));
								return;
							}
							startPolling(statusEl, btn, lockField,
								action === "update" ? _("dae updated") : _("Geo databases updated"));
						}).catch(function() {
							// rpc 本身失败时按钮不能一直灰着
							btn.disabled = false;
							ui.addTimeLimitedNotification(null,
								E("p", "\u2717 " + _("Failed to start the update. Check the connection and retry.")), 8000, "error");
						});
					},
				}, [label]);
				if (active) {
					btn.disabled = true;
					startPolling(statusEl, btn, lockField,
						action === "update" ? _("dae updated") : _("Geo databases updated"));
				}
				return E("span", {}, [btn, statusEl]);
			}

			// 更新按钮行：先建容器，再按后端两个失败布尔同步「上次更新失败」角标
			var updCtrlChildren = [
				updBtn(_("Update dae"), "update",     "dae_updating", s.dae_updating),
				updBtn(_("Update Geo"), "update_geo", "geo_updating", s.geo_updating),
				geoDateEl,
			];
			var updRow = E("div", { class: "dae-ctrl" }, updCtrlChildren);

			function syncFailBadge(daeFailed, geoFailed) {
				var old = document.getElementById("dae-last-update-failed");
				if (old && old.parentNode) old.parentNode.removeChild(old);
				if (!daeFailed && !geoFailed) return;
				var which = [];
				if (daeFailed) which.push(_("dae"));
				if (geoFailed) which.push(_("Geo"));
				updRow.appendChild(E("span", { id: "dae-last-update-failed", style: "color:#d33;font-size:.85em" },
					["\u2717 " + _("Last update failed (%s) \u2014 see /var/log/dae/dae.log").format(which.join(" / "))]));
			}
			syncFailBadge(!!s.dae_update_failed, !!s.geo_update_failed);

			var updDiv = E("div", { class: "cbi-value" }, [
				E("label", { class: "cbi-value-title" }, _("Updates")),
				E("div", { class: "cbi-value-field" }, [updRow]),
			]);

			// 样式块放在两个返回分支都能覆盖到的位置
			var styleEl = E("style", {}, SWITCH_CSS);

			// 没装 dae：不给服务控制；compatEl 可能为 null，不能塞进 children
			if (!s.version) {
				var nodes = [styleEl, statusDiv];
				if (compatEl) nodes.push(compatEl);
				nodes.push(channelDiv, updDiv);
				return E("div", {}, nodes);
			}

			// ── Service control ──────────────────────────────────
			var btn_start = E("button", {
				class: "btn cbi-button cbi-button-positive", disabled: true,
				click: function() {
					// 不用全屏 modal：这个调用要跑 dae validate（1~3 秒），遮罩像卡死。
					// 改成按钮置灰 + 状态行内联提示。
					btn_start.disabled = true;
					setBusy(_("Starting %s...").format(NAME));
					RPC.setInitAction(NAME, "start");
				},
			}, [_("Start")]);

			var btn_restart = E("button", {
				class: "btn cbi-button cbi-button-apply", disabled: true,
				click: function() {
					btn_restart.disabled = true;
					setBusy(_("Restarting %s...").format(NAME));
					RPC.setInitAction(NAME, "restart");
				},
			}, [_("Restart")]);

			var btn_stop = E("button", {
				class: "btn cbi-button cbi-button-reset", disabled: true,
				click: function() {
					btn_stop.disabled = true;
					setBusy(_("Stopping %s...").format(NAME));
					RPC.setInitAction(NAME, "stop");
				},
			}, [_("Stop")]);

			// 开机自启拨杆：直接落到 /etc/init.d/dae enable|disable（rc.d 软链）
			var autoChk = E("input", {
				type: "checkbox",
				class: "dae-switch-input",
				change: function() {
					var want = autoChk.checked;
					autoChk.disabled = true;
					_setInitAction(NAME, want ? "enable" : "disable").then(function(res) {
						var ok = (res && typeof res === "object") ? res.result : res;
						if (ok === false) {
							autoChk.checked = !want;
							ui.addTimeLimitedNotification(null, E("p", "\u2717 " + _("Failed to change autostart.")), 8000, "error");
						}
						else {
							ui.addTimeLimitedNotification(null,
								E("p", "\u2713 " + (want ? _("Autostart enabled.") : _("Autostart disabled."))), 5000, "info");
						}
					}).catch(function() {
						autoChk.checked = !want;
						ui.addTimeLimitedNotification(null, E("p", "\u2717 " + _("Failed to change autostart.")), 8000, "error");
					}).finally(function() {
						autoChk.disabled = false;
					});
				},
			});
			autoChk.checked = !!s.enabled;

			// 整块是 label，点文字也能切换；msgid 用英文，中文在 po/zh_Hans
			var autoSwitch = E("label", { class: "dae-auto", title: _("Autostart") }, [
				E("span", { class: "dae-switch-text" }, _("Autostart")),
				E("span", { class: "dae-switch" }, [
					autoChk,
					E("span", { class: "dae-switch-slider" })
				]),
			]);

			// 热加载：init.d hot_reload → dae reload（SIGUSR1），不断连接
			var btn_reload = E("button", {
				class: "btn cbi-button cbi-button-action",
				click: function() {
					setBusy(_("Hot reload"));
					_setInitAction(NAME, "reload_config").then(function(res) {
						var ok = (res && typeof res === "object") ? res.result : res;
						if (ok !== false)
							setConfigDirty(false);   // 已下发重载，去掉角标
						ui.addTimeLimitedNotification(null,
							E("p", ok === false ? "\u2717 " + _("Hot reload failed.") : "\u2713 " + _("Config hot-reloaded.")),
							ok === false ? 8000 : 5000,
							ok === false ? "error" : "info");
					}).catch(function() {
						ui.addTimeLimitedNotification(null, E("p", "\u2717 " + _("Hot reload failed.")), 8000, "error");
					}).finally(function() {
						setBusy("");
					});
				},
			}, [_("Hot reload")]);

			btn_start.disabled   = !!s.running;
			btn_restart.disabled = false;
			btn_stop.disabled    = !s.running;
			btn_reload.disabled  = !s.running;   // 没在跑就没什么可热加载的，和停止按钮一样灰着

			// 状态行刷新时顺带把按钮的可用状态一起修正
			_ctrls = { start: btn_start, restart: btn_restart, stop: btn_stop, reload: btn_reload };

			var ctrlDiv = E("div", { class: "cbi-value" }, [
				E("label", { class: "cbi-value-title" }, _("Service Control")),
				E("div", { class: "cbi-value-field" }, [
					E("div", { class: "dae-ctrl" }, [
						btn_start,
						btn_restart,
						btn_stop,
						E("span", { class: "dae-sep" }),
						autoSwitch,
						E("span", { class: "dae-sep" }),
						btn_reload,
					]),
				]),
			]);

			var nodes = [styleEl, statusDiv];
			if (compatEl) nodes.push(compatEl);
			nodes.push(ctrlDiv, channelDiv, updDiv);
			return E("div", {}, nodes);
		});
	},

	// 由 overview 的保存流程调用：标记"已保存但未生效"
	markSaved: function() {
		setConfigDirty(true);
	},
});

return L.Class.extend({
	getStatus: statusWidget,
});
