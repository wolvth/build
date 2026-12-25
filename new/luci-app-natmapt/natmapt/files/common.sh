#!/bin/bash
# Copyright (C) 2023 muink https://github.com/muink
#
# depends curl jsonfilter

# natmap-curl is normally a symlink to curl maintained by postinst/uci-defaults.
# Fall back to curl directly when the symlink is missing or dangling (e.g.
# before first reboot or a manual prerm run during package upgrade).
CURL="$(command -v natmap-curl 2>/dev/null)"
[ -x "$CURL" ] || CURL="$(command -v curl)"

# JSON_EXPORT <json>
JSON_EXPORT() {
	for k in $ALL_PARAMS; do
		jsonfilter -qs "$1" -e "$k=@['$k']"
	done
}

# INIT_GLOBAL_VAR <var1> [var2] [var3] ...
INIT_GLOBAL_VAR() {
	for _key in "$@"; do
		eval "$_key=''"
	done
}
