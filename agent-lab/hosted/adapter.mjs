import {handle} from "./server.mjs";
import home from "./public/index.html?raw";
import correlation from "./public/correlate.js?raw";
import flow from "./public/flow.js?raw";
import app from "./public/app.js?raw";
import style from "./public/style.css?raw";
import connect from "./public/connect.html?raw";
import setup from "./public/connect.js?raw";

import learn from "./public/learn.html?raw";
import learnCSS from "./public/learn.css?raw";
import sysCSS from "./public/learn-system.css?raw";
import io from "./public/learn-io.mjs?raw";
import learnUI from "./public/learn.mjs?raw";
import learnView from "./public/learn-view.mjs?raw";
import learnModel from "./public/learn-model.mjs?raw";
import sysView from "./public/learn-system.mjs?raw";
import compare from "./public/compare.html?raw";
import pairUI from "./public/pair-ui.mjs?raw";
import pairView from "./public/pair-view.mjs?raw";
import compareCSS from "./public/pair.css?raw";
import metrics from "./public/comparison.mjs?raw";
import guided from "./samples/guided.json" with { type:"json" };
import autonomous from "./samples/autonomous.json" with { type:"json" };

const pages = new Map([
  ["/",["text/html",learn]],
  ["/learn-io.mjs",["text/javascript",io]],
  ["/learn",["text/html",learn]],
  ["/learn.css",["text/css",learnCSS]],
  ["/learn-system.css",["text/css",sysCSS]],
  ["/learn.mjs",["text/javascript",learnUI]],
  ["/learn-view.mjs",["text/javascript",learnView]],
  ["/learn-model.mjs",["text/javascript",learnModel]],
  ["/learn-system.mjs",["text/javascript",sysView]],
  ["/compare",["text/html",compare]],["/pair.css",["text/css",compareCSS]],
  ["/pair-ui.mjs",["text/javascript",pairUI]],["/pair-view.mjs",["text/javascript",pairView]],
  ["/comparison.mjs",["text/javascript",metrics]],
  ["/compare-example.json",["application/json",JSON.stringify([guided,autonomous])]],
  ["/analysis",["text/html",home]],["/style.css",["text/css",style]],
  ["/correlate.js",["text/javascript",correlation]],["/flow.js",["text/javascript",flow]],
  ["/app.js",["text/javascript",app]],["/connect",["text/html",connect]],
  ["/connect.js",["text/javascript",setup]]
]);

export function serve(request, env) {
  const path = new URL(request.url).pathname;
  if (path.startsWith("/api/")) return handle(request, env);
  const file = pages.get(path);
  if (!file || !["GET","HEAD"].includes(request.method)) return new Response(null,{status:404});
  return new Response(request.method==="HEAD" ? null : file[1], {headers:{
    "Content-Type":file[0]+"; charset=utf-8",
    "Cache-Control":"private, no-store",
    "Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Referrer-Policy":"no-referrer",
    "X-Content-Type-Options":"nosniff"
  }});
}
