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
		printf '[%s] [NATMAP] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> /var/log/natmap.log 2>/dev/null || true
	fi
}

# Per-section runtime state (tmpfs, dotfiles so status *.json loops ignore them):
#   .gen.<sid>      latest mapping key; background retries abort when superseded
#   .notified.<sid> last mapping key successfully notified (dedup across restarts)
#   .ddns.<sid>     last mapping+config key successfully pushed to DDNS
#   .custom.<sid>   last mapping+script key successfully run
#   .rwfw.<sid>     "epoch count" for RWFW restart loop guard
_state_get() { cat "$STATUS_PATH/.$1.$SECTIONID" 2>/dev/null; }
_state_set() {
	local _f="$STATUS_PATH/.$1.$SECTIONID"
	printf '%s' "$2" > "$_f.tmp.$$" 2>/dev/null && mv -f "$_f.tmp.$$" "$_f" 2>/dev/null || rm -f "$_f.tmp.$$" 2>/dev/null
}
_state_del() {
	local _f="$STATUS_PATH/.$1.$SECTIONID"
	[ "$(cat "$_f" 2>/dev/null)" = "$2" ] && rm -f "$_f" 2>/dev/null
}

# Run a callback in the background with bounded retries.
#   - aborts as soon as .gen.<sid> no longer equals <key> (a newer mapping
#     superseded this snapshot, so stale retries cannot overwrite newer
#     DDNS records or send outdated notifications);
#   - stops immediately when the callback exits 2 (permanent failure, e.g.
#     Telegram 4xx), so outer retries do not hammer an invalid request.
#   - retry interval 5m, up to 4 attempts (same budget as the old fallloop).
_retry() {
	local _label="$1" _key="$2" _func="$3" _param="$4"
	local _err=1 _count=0
	while [ "$_count" -lt 4 ]; do
		[ "$(_state_get gen)" = "$_key" ] || {
			ulog "$_label aborted: superseded by newer mapping"
			return 0
		}
		"$_func" "$_param"
		_err=$?
		[ "$_err" -eq 0 ] && return 0
		[ "$_err" -eq 2 ] && {
			ulog "$_label permanent failure (rc=2), retry stopped"
			return 2
		}
		_count=$((_count + 1))
		[ "$_count" -ge 4 ] && break
		sleep 5m
	done
	return $_err
}

# Escape the characters that are special in a sed REPLACEMENT (backslash,
# ampersand, and the `|` delimiter). Values are interpolated into the notify
# template below; a Comment like `a|b & c\d` used to abort the substitution
# with `sed: no :&` and send an empty message body.
_sed_esc() { printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'; }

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
	# read makes JSON.parse() throw, hiding the instance for one poll.
	if json_dump > "$STATUS_PATH/$PPID.json.tmp" 2>/dev/null; then
		mv -f "$STATUS_PATH/$PPID.json.tmp" "$STATUS_PATH/$PPID.json"
	else
		rm -f "$STATUS_PATH/$PPID.json.tmp"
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
_state_set gen "$_mkey"

# Refresh client listen port (idempotent; backgrounded so an unreachable
# client web UI cannot delay notify/DDNS/firewall updates).
if [ -n "$REFRESH" ]; then
	(
		json_init
		json_load "$REFRESH_PARAM"
		json_add_int port "$port"
		"$REFRESH" "$(json_dump)"
	) &
fi

if [ -n "$NOTIFY" ]; then
	if [ "$(_state_get notified)" = "$_mkey" ]; then
		ulog "NOTIFY skipped for $SECTIONID: mapping unchanged ($ip:$port)"
	else
		_state_set notified "$_mkey"
		_text="$(jsonfilter -qs "$NOTIFY_PARAM" -e '@["text"]')"
		[ -z "$_text" ] && _text="NATMap: ${COMMENT:+$COMMENT: }[${protocol^^}] $inner_ip:$inner_port -> $ip:$port" \
		|| _text="$(printf '%s' "$_text" | sed " \
			s|<comment>|$(_sed_esc "$COMMENT")|g; \
			s|<protocol>|$(_sed_esc "$protocol")|g; \
			s|<inner_ip>|$(_sed_esc "$inner_ip")|g; \
			s|<inner_port>|$(_sed_esc "$inner_port")|g; \
			s|<ip4p>|$(_sed_esc "$ip4p")|g; \
			s|<ip>|$(_sed_esc "$ip")|g; \
			s|<port>|$(_sed_esc "$port")|g")"
		json_init
		json_load "$NOTIFY_PARAM"
		json_add_string comment "$COMMENT"
		json_add_string text "$_text"
		_nparam="$(json_dump)"
		(
			_retry NOTIFY "$_mkey" "$NOTIFY" "$_nparam" || _state_del notified "$_mkey"
		) &
	fi
fi

if [ -n "$DDNS" ]; then
	_dkey="$_mkey|$(printf '%s' "$DDNS_PARAM" | md5sum 2>/dev/null | cut -d' ' -f1)"
	if [ "$(_state_get ddns)" = "$_dkey" ]; then
		ulog "DDNS skipped for $SECTIONID: mapping/config unchanged ($ip:$port)"
	else
		_state_set ddns "$_dkey"
		_hostype="$(jsonfilter -qs "$DDNS_PARAM" -e '@["hostype"]')"
		_content="$(jsonfilter -qs "$DDNS_PARAM" -e '@["txt_content"]')"
		_svcparams="$(jsonfilter -qs "$DDNS_PARAM" -e '@["https_svcparams"]')"
		_content="$(echo "$_content" | sed "s,{{port}},${port},")"                                          # port
		_svcparams="$(echo "$_svcparams" | sed -E "s,\s*(port=\d*|$), port=${port},")"                      # port
		_content="$(echo "$_content" | sed "s,{{ip}},${ip},")"                                              # ip
		[ "$_hostype" = A ]    && _svcparams="$(echo "$_svcparams" | sed -E "s|\b(ipv4hint=)\S*|\1${ip}|")" # ipv4hint
		[ "$_hostype" = AAAA ] && _svcparams="$(echo "$_svcparams" | sed -E "s|\b(ipv6hint=)\S*|\1${ip}|")" # ipv6hint
		json_init
		json_load "$DDNS_PARAM"
		json_add_string txt_content "$_content"
		json_add_string https_svcparams "$_svcparams"
		json_add_string ip "$ip"
		json_add_int port "$port"
		_dparam="$(json_dump)"
		(
			_retry DDNS "$_mkey" "$DDNS" "$_dparam" || _state_del ddns "$_dkey"
		) &
	fi
fi

if [ -n "${CUSTOM_SCRIPT}" ]; then
	_ckey="$_mkey|$(printf '%s' "${CUSTOM_SCRIPT}|$*" | md5sum 2>/dev/null | cut -d' ' -f1)"
	if [ "$(_state_get custom)" = "$_ckey" ]; then
		ulog "CUSTOM_SCRIPT skipped for $SECTIONID: mapping unchanged ($ip:$port)"
	else
		_state_set custom "$_ckey"
		(
			export -n CUSTOM_SCRIPT
			"${CUSTOM_SCRIPT}" "$ip" "$port" "$ip4p" "$inner_port" "$protocol" "$inner_ip" "$SECTIONID" "$COMMENT" "$@"
			_rc=$?
			[ "$_rc" -eq 0 ] || _state_del custom "$_ckey"
		) &
	fi
fi

# Keep firewall dest_port(forward port) consistent with the public port.
# Done LAST so the procd-triggered instance restart (definition changed) cannot
# kill this callback before notify/DDNS/refresh/custom have been launched; the
# new instance's callback is deduplicated by the .notified/.ddns/.custom state.
# Guard against a restart loop: with a random port range (`a~b`) natmap picks a
# new local port on every restart, which can change the public port again and
# otherwise re-trigger this block forever.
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
			ulog "RWFW restart suppressed for $SECTIONID: public port keeps changing (fw=$_cur now=$port, $_cnt changes within 60s); avoid random port range with forward_port=0 or use forward_mode=via"
		fi
	fi
fi
