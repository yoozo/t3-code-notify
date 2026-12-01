// Redirect only this fixture's fake Slack endpoint to the local HTTP receiver.
import https from "node:https";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
https.request = (url, options, callback) => {
  if (
    new URL(url).href !==
    "https://hooks.slack.com/services/T123/B123/PRIVATE-WEBHOOK"
  )
    throw Error("unexpected webhook");
  return http.request(process.env.TEST_RECEIVER, options, callback);
};
syncBuiltinESMExports();
