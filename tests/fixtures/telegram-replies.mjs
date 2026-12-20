import https from "node:https";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
https.request = (url, options, callback) => {
  const prefix = "https://api.telegram.org/bot123:PRIVATE-BOT/";
  if (!url.startsWith(prefix)) throw Error("Unexpected Telegram endpoint");
  return http.request(
    new URL(url.slice(prefix.length), process.env.TEST_RECEIVER),
    options,
    callback,
  );
};
syncBuiltinESMExports();
