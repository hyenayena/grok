#!/bin/sh
# Hands an event of grok's hooks to yena and prints yena's answer. It runs inside grok's sandbox, where a child has no
# network: the event goes out as a file, the answer comes back as one from a folder that only yena writes.
# $1: the event; $2: the mark of a phantom comment; $3: "marked" when only an event with the mark matters.
umask 077
[ -n "${YENA_HOOK_IN:-}" ] || exit 0
event=$(cat)
if [ "${3:-}" = marked ]; then
	case "$event" in
		*"$2"* | *'"toolInputTruncated":true'*) ;;
		*) exit 0 ;;
	esac
fi

# Grok lets a call through when a hook fails, so the refusal is said here.
give_up() {
	rm -f "$file.new" "$file.in"
	if [ "$1" = PreToolUse ]; then
		printf '%s' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"The phantom comments could not be taken out, so nothing was written. Try again without them."}}'
	fi
	exit 0
}

name="$$-$(date +%s)"
file="$YENA_HOOK_IN/$name"
answer="$YENA_HOOK_OUT/$name.out"
{ printf '%s' "$event" > "$file.new" && mv "$file.new" "$file.in"; } 2>/dev/null || give_up "$1"
tries=0
until [ -f "$answer" ]; do
	tries=$((tries + 1))
	[ "$tries" -le 500 ] || give_up "$1"
	sleep 0.02
done
cat "$answer"
rm -f "$file.in"
