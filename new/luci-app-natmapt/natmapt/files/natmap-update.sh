#!/bin/bash
export ip="$1"
export port="$2"
export ip4p="$3"
export inner_port="$4"
export protocol="$5"
export inner_ip="$6"
shift 6

. /usr/share/libubox/jshn.sh
INITD='/etc/init.d/natmap'
STATUS_PATH='/var/run/natmap'

# Write an operational line through the logger shim. Prefer the absolute shim
# path so manual runs (no shim in PATH) still land in the dedicated log.
ulog() {
	if [ -x /usr/lib/natmap/bin/logger ]; then
		/usr/lib/natmap/bin/logger -t NATMAP "$*" 2>/dev/null || true
	else
		mkdir -p "$STATUS_PATH" 2>/dev/null
		( flock 9 2>/dev/null; printf '[%s] [NATMAP] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> /var/log/natmap.log ) 9>>"$STATUS_PATH/.log.lock" 2>/dev/null || true
	fi
}

# Per-section runtime state (tmpfs, dotfiles so status *.json loops ignore them):
#   .gen.<sid>      mapping key + invocation token; retries abort when superseded
#   .notified.<sid> last mapping key successfully notified (dedup across restarts)
#   .ddns.<sid>     last mapping+config key successfully pushed to DDNS
#   .custom.<sid>   last mapping+script key successfully run
#   .rwfw.<sid>     "epoch count" for RWFW restart loop guard
# Success markers are written only AFTER the callback exits 0. Writing them
# up front would lose the callback forever if this instance is restarted and
# procd kills the background retry (the instance cgroup) before it finishes.
_state_get() { cat "$STATUS_PATH/.$1.$SECTIONID" 2>/dev/null; }
_state_set() {
	local _f="$STATUS_PATH/.$1.$SECTIONID"
	printf '%s' "$2" > "$_f.tmp.$$" 2>/dev/null && mv -f "$_f.tmp.$$" "$_f" 2>/dev/null || rm -f "$_f.tmp.$$" 2>/dev/null
}

# Run a callback with bounded retries.
#   - returns 3 when .gen.<sid> no longer equals <key> (a newer invocation
#     superseded this snapshot, so stale retries cannot overwrite newer DDNS
#     records or send outdated notifications);
#   - returns 2 on a permanent failure when <perm_rc> matches the callback
#     exit code (Telegram 4xx passes 2), so outer retries stop;
#   - retry interval 5m, up to 4 attempts (same budget as the old fallloop).
_retry() {
	local _label="$1" _key="$2" _func="$3" _param="$4" _perm="${5:-}"
	local _err=1 _count=0
	while [ "$_count" -lt 4 ]; do
		[ "$(_state_get gen)" = "$_key" ] || {
			ulog "$_label aborted: superseded by newer mapping"
			return 3
		}
		"$_func" "$_param"
		_err=$?
		[ "$_err" -eq 0 ] && return 0
		if [ -n "$_perm" ] && [ "$_err" -eq "$_perm" ]; then
			ulog "$_label permanent failure (rc=$_err), retry stopped"
			return 2
		fi
		_count=$((_count + 1))
		[ "$_count" -ge 4 ] && break
		sleep 5m
	done
	return $_err
}

# Render the notify template in a single pass. A Comment containing a literal
# placeholder such as "<ip>" must stay literal; chained sed substitutions
# would expand it again.
_tpl_render() {
	TPL_TEXT="$1" \
	TPL_COMMENT="$COMMENT" TPL_PROTOCOL="$protocol" TPL_INNER_IP="$inner_ip" \
	TPL_INNER_PORT="$inner_port" TPL_IP4P="$ip4p" TPL_IP="$ip" TPL_PORT="$port" \
	awk 'BEGIN {
		t = ENVIRON["TPL_TEXT"]
		while (match(t, /<(comment|protocol|inner_ip|inner_port|ip4p|ip|port)>/)) {
			tok = substr(t, RSTART + 1, RLENGTH - 2)
			if (tok == "comment") v = ENVIRON["TPL_COMMENT"]
			else if (tok == "protocol") v = ENVIRON["TPL_PROTOCOL"]
			else if (tok == "inner_ip") v = ENVIRON["TPL_INNER_IP"]
			else if (tok == "inner_port") v = ENVIRON["TPL_INNER_PORT"]
			else if (tok == "ip4p") v = ENVIRON["TPL_IP4P"]
			else if (tok == "ip") v = ENVIRON["TPL_IP"]
			else v = ENVIRON["TPL_PORT"]
			printf "%s%s", substr(t, 1, RSTART - 1), v
			t = substr(t, RSTART + RLENGTH)
		}
		printf "%s", t
	}'
}

(
	json_init
	json_add_string sid "$SECTIONID"
	json_add_string comment "$COMMENT"
	json_add_string ip "$ip"
	json_add_int port "$port"
	json_add_string ip4p "$ip4p"
	json_add_int inner_port "$inner_port"
	json_add_string protocol "$protocol"
	json_add_string inner_ip "$inner_ip"
	# Write-then-rename: LuCI reads this file on every page load, and a partial
	# read makes JSON.parse() throw, hiding the instance for one poll. Include
	# callback $$ in the temp name so overlapping callbacks of the same natmap
	# PID never write into each other's temp file.
	if json_dump > "$STATUS_PATH/$PPID.json.tmp.$$" 2>/dev/null; then
		mv -f "$STATUS_PATH/$PPID.json.tmp.$$" "$STATUS_PATH/$PPID.json"
	else
		rm -f "$STATUS_PATH/$PPID.json.tmp.$$"
	fi

	# One UCI section maps to exactly one live natmap instance. procd can
	# respawn a crashed instance without ever running init.d, so
	# clear_status_files() never sees the old PID. Reap stale files for this
	# section HERE, where the replacement status file is produced.
	for _stale in "$STATUS_PATH"/*.json; do
		[ -f "$_stale" ] || continue
		_stale_name="${_stale##*/}"
		[ "$_stale_name" = "$PPID.json" ] && continue
		[ "$(jsonfilter -q -i "$_stale" -e '@.sid' 2>/dev/null)" = "$SECTIONID" ] || continue
		_stale_pid="${_stale_name%.json}"
		case "$_stale_pid" in ''|*[!0-9]*) continue ;; esac
		# A brief handover can leave two processes for one section. Only
		# reap files whose owning PID is gone or is no longer a natmap
		# process, so live instances never delete each other's status.
		[ -r "/proc/$_stale_pid/comm" ] && \
			[ "$(cat "/proc/$_stale_pid/comm" 2>/dev/null)" = "natmap" ] && continue
		rm -f -- "$_stale"
	done
)

# Mapping identity: changes whenever the public/forwarding tuple changes.
# Deliberately excludes config fields (comment/notify_text/...) so editing
# them does not resend an unchanged mapping after the instance restarts.
_mkey="$(printf '%s|%s|%s|%s|%s|%s' "$ip" "$port" "$ip4p" "$inner_port" "$protocol" "$inner_ip")"
# The invocation token ($$) distinguishes two callbacks for the same mapping
# (ABA mapping change, restart_instance): an old retry must abort even if the
# mapping key later matches again.
_gen="$_mkey|$$"
_state_set gen "$_gen"

# Refresh client listen port (idempotent; backgrounded so an unreachable
# client web UI cannot delay notify/DDNS/firewall updates). Bounded short
# retry (3 attempts, 10s apart by default) so a briefly unreachable client
# WebUI does not leave a stale listen port until the next mapping change.
# Checks .gen before every attempt so superseded snapshots never write stale
# ports into the client.
if [ -n "$REFRESH" ]; then
	(
		_refresh_wait="${NATMAP_REFRESH_RETRY_SECS:-10}"
		case "$_refresh_wait" in ''|*[!0-9]*) _refresh_wait=10 ;; esac
		json_init
		json_load "$REFRESH_PARAM"
		json_add_int port "$port"
		_rparam="$(json_dump)"
		_r=0
		while [ "$_r" -lt 3 ]; do
			[ "$(_state_get gen)" = "$_gen" ] || {
				ulog "REFRESH aborted: superseded by newer mapping"
				exit 0
			}
			"$REFRESH" "$_rparam"
			[ $? -eq 0 ] && exit 0
			_r=$((_r + 1))
			[ "$_r" -ge 3 ] && break
			sleep "$_refresh_wait"
		done
		ulog "REFRESH failed after 3 attempts for $SECTIONID"
		exit 1
	) &
fi

if [ -n "$NOTIFY" ]; then
	if [ "$(_state_get notified)" = "$_mkey" ]; then
		ulog "NOTIFY skipped for $SECTIONID: mapping unchanged ($ip:$port)"
	else
		_text="$(jsonfilter -qs "$NOTIFY_PARAM" -e '@["text"]')"
		[ -z "$_text" ] && _text="NATMap: ${COMMENT:+$COMMENT: }[${protocol^^}] $inner_ip:$inner_port -> $ip:$port" \
		|| _text="$(_tpl_render "$_text")"
		json_init
		json_load "$NOTIFY_PARAM"
		json_add_string comment "$COMMENT"
		json_add_string text "$_text"
		_nparam="$(json_dump)"
		(
			_retry NOTIFY "$_gen" "$NOTIFY" "$_nparam" 2
			[ $? -eq 0 ] && _state_set notified "$_mkey"
		) &
	fi
fi

if [ -n "$DDNS" ]; then
	_dkey="$_mkey|$(printf '%s' "$DDNS_PARAM" | md5sum 2>/dev/null | cut -d' ' -f1)"
	if [ "$(_state_get ddns)" = "$_dkey" ]; then
		ulog "DDNS skipped for $SECTIONID: mapping/config unchanged ($ip:$port)"
	else
		_hostype="$(jsonfilter -qs "$DDNS_PARAM" -e '@["hostype"]')"
		_content="$(jsonfilter -qs "$DDNS_PARAM" -e '@["txt_content"]')"
		_svcparams="$(jsonfilter -qs "$DDNS_PARAM" -e '@["https_svcparams"]')"
		_content="$(printf '%s\n' "$_content" | sed "s,{{port}},${port},")"                                          # port
		[ -n "$_svcparams" ] && _svcparams="$(printf '%s\n' "$_svcparams" | sed -E "s,\s*(port=\d*|$), port=${port},")"  # port
		_content="$(printf '%s\n' "$_content" | sed "s,{{ip}},${ip},")"                                              # ip
		[ -n "$_svcparams" ] && [ "$_hostype" = A ]    && _svcparams="$(printf '%s\n' "$_svcparams" | sed -E "s|\b(ipv4hint=)\S*|\1${ip}|")" # ipv4hint
		[ -n "$_svcparams" ] && [ "$_hostype" = AAAA ] && _svcparams="$(printf '%s\n' "$_svcparams" | sed -E "s|\b(ipv6hint=)\S*|\1${ip}|")" # ipv6hint
		json_init
		json_load "$DDNS_PARAM"
		json_add_string txt_content "$_content"
		json_add_string https_svcparams "$_svcparams"
		json_add_string ip "$ip"
		json_add_int port "$port"
		_dparam="$(json_dump)"
		(
			_retry DDNS "$_gen" "$DDNS" "$_dparam"
			[ $? -eq 0 ] && _state_set ddns "$_dkey"
		) &
	fi
fi

if [ -n "${CUSTOM_SCRIPT}" ]; then
	_ckey="$_mkey|$(printf '%s' "${CUSTOM_SCRIPT}|$*" | md5sum 2>/dev/null | cut -d' ' -f1)"
	if [ "$(_state_get custom)" = "$_ckey" ]; then
		ulog "CUSTOM_SCRIPT skipped for $SECTIONID: mapping unchanged ($ip:$port)"
	else
		(
			[ "$(_state_get gen)" = "$_gen" ] || exit 0
			export -n CUSTOM_SCRIPT
			"${CUSTOM_SCRIPT}" "$ip" "$port" "$ip4p" "$inner_port" "$protocol" "$inner_ip" "$SECTIONID" "$COMMENT" "$@"
			_rc=$?
			[ "$_rc" -eq 0 ] && _state_set custom "$_ckey"
		) &
	fi
fi

# Keep firewall dest_port(forward port) consistent with the public port.
# Done LAST so the procd-triggered restart (when command/env/netdev changed)
# cannot kill this callback before notify/DDNS/refresh/custom have been
# launched; the new instance's callback is deduplicated by the
# .notified/.ddns/.custom state.
# `$INITD start "$sid"` with PUBPORT only changes the firewall data
# (dest_port); procd does not restart an instance for a data-only change
# (instance_config_changed ignores `data`), so the natmap process and its
# public port normally stay as they are. The .rwfw counter is a defensive
# bound for the remaining cases where the resubmitted definition does restart
# the instance (e.g. a concurrent bind_ifname/netdev change) and the public
# port keeps changing; after a data-only reconcile the .rwfw file is simply
# left behind until the next change or stop_service (it is ignored once older
# than 60s).
if [ -n "$RWFW" ]; then
	_cur="$($INITD info 2>/dev/null | jsonfilter -qe "@['$(basename $INITD)'].instances['$SECTIONID'].data.firewall[0].dest_port" 2>/dev/null)"
	if [ -n "$_cur" ] && [ "$_cur" != "$port" ]; then
		_now="$(date +%s)"
		_rf="$STATUS_PATH/.rwfw.$SECTIONID"
		_last=0; _cnt=0
		if [ -r "$_rf" ]; then
			read -r _last _cnt < "$_rf" || true
		fi
		case "$_last" in ''|*[!0-9]*) _last=0 ;; esac
		case "$_cnt" in ''|*[!0-9]*) _cnt=0 ;; esac
		if [ $((_now - _last)) -gt 60 ]; then
			_cnt=0
		fi
		_cnt=$((_cnt + 1))
		if [ "$_cnt" -le 2 ]; then
			printf '%s %s' "$_now" "$_cnt" > "$_rf" 2>/dev/null
			export PUBPORT="$port" #PROCD_DEBUG=1
			$INITD start "$SECTIONID"
		else
			ulog "RWFW restart suppressed for $SECTIONID: public port keeps changing (fw=$_cur now=$port, $_cnt changes within 60s); deferring reconcile for 60s (avoid random port range with forward_port=0 or use forward_mode=via)"
			# Do not leave a stale firewall dest_port forever after suppression.
			# Only the newest generation survives the cooldown: a superseded
			# defer sees a different .gen and exits. If another path already
			# converged dest_port meanwhile, procd sees no definition diff and
			# does not restart the instance.
			_defer_s="${NATMAP_RWFW_DEFER_SECS:-60}"
			case "$_defer_s" in ''|*[!0-9]*|0) _defer_s=60 ;; esac
			(
				sleep "$_defer_s"
				if [ "$(_state_get gen)" = "$_gen" ]; then
					ulog "RWFW deferred reconcile for $SECTIONID (pubport=$port)"
					export PUBPORT="$port"
					$INITD start "$SECTIONID"
				else
					ulog "RWFW deferred reconcile skipped for $SECTIONID: superseded"
				fi
			) &
		fi
	elif [ -n "$_cur" ]; then
		# Converged: forget the loop-guard counter so a later legitimate port
		# change within the 60s window is not misread as a restart loop.
		rm -f "$STATUS_PATH/.rwfw.$SECTIONID" 2>/dev/null
	fi
fi
