import https from "node:https";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
https.request = (url, options, callback) => {
  if (url !== "https://api.telegram.org/bot123:PRIVATE-BOT/sendMessage")
    throw Error("Unexpected Telegram endpoint");
  return http.request(process.env.TEST_RECEIVER, options, callback);
};
syncBuiltinESMExports();
