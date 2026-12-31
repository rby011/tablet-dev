import {handle} from "./server.mjs";
import home from "./public/index.html?raw";
import correlation from "./public/correlate.js?raw";
import flow from "./public/flow.js?raw";
import app from "./public/app.js?raw";
import style from "./public/style.css?raw";
import connect from "./public/connect.html?raw";
import setup from "./public/connect.js?raw";

const pages = new Map([
  ["/",["text/html",home]],["/style.css",["text/css",style]],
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
