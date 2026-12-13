# shellcheck shell=bash

if [ "$(is_true "${CLOUDFLARED_AUTO_UPDATE:-false}")" = '1' ]; then
	if [ "${CLOUDFLARED_PATH:-}" != '/data/cloudflared/cloudflared' ]; then
		log_error 'Cloudflared auto-update requires CLOUDFLARED_PATH=/data/cloudflared/cloudflared. Skipping download.'
	else
		log_info 'Checking for a stable cloudflared update ...'
		if ! s6-setuidgid "$PUID:$PGID" node /app/lib/cloudflared-update.js; then
			log_error 'Could not update cloudflared. NPM will start and use the existing copy if available.'
		fi
	fi
fi
