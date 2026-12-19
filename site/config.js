/* Build flavour. The self-hosted server (server.py) uses its own relay under /api, so static=false.
   deploy/build_pages.sh overwrites this file in the GitHub Pages copy with static=true (public MQTT brokers, end-to-end encrypted). */
window.CAPTIONS = { static: false };
