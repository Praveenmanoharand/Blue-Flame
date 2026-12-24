# BlueFlame Camera FTP runtime fork
Based on the locally installed MIT-licensed ftp-srv 4.6.3 package (Tyler Stewart).
The original LICENSE is included. Source and entrypoint retained; unused CLI, types and development tooling are not included.
Changes: removed ip and uuid package dependencies. Address comparison uses Node net.isIP and SocketAddress with fail-closed invalid input handling; identifiers use Node crypto.randomUUID. Removed yargs (CLI only). No public IP classification or vulnerable UUID buffer APIs remain. Camera bridge still blocks active FTP and destructive/read commands and operates on a trusted private IPv4 LAN. This is a maintained local fork, not an official upstream security release.
