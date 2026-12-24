const FRONTEND_ORIGIN = "https://dean-felix.github.io";
const FRONTEND_HOME = FRONTEND_ORIGIN + "/deriv-signal-analyzer/";
const API_BASE = "https://api.derivws.com";
const AUTH_BASE = "https://auth.deriv.com";
const oauthAttempts = new Map<string, { verifier: string; expiresAt: number }>();
const sessions = new Map<string, { accessToken: string; expiresAt: number }>();

function response(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), { status, headers: {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": FRONTEND_ORIGIN,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, X-Deriv-Session",
    "cache-control": "no-store", "pragma": "no-cache", "vary": "Origin", ...headers
  }});
}
function randomToken(bytes = 32) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2,"0")).join("");
}
function base64url(bytes: Uint8Array) {
  let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
}
async function pkceChallenge(verifier: string) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier))));
}
function cleanExpired() {
  const now=Date.now();
  for(const [k,v] of oauthAttempts) if(v.expiresAt<=now) oauthAttempts.delete(k);
  for(const [k,v] of sessions) if(v.expiresAt<=now) sessions.delete(k);
}
function sessionFor(req: Request) {
  const key=req.headers.get("x-deriv-session")||"";
  if(!/^[a-f0-9]{64}$/.test(key)) return null;
  const s=sessions.get(key);
  if(!s||s.expiresAt<=Date.now()){sessions.delete(key);return null;}
  return s;
}
async function derivRequest(path:string,token:string,init:RequestInit={}) {
  const headers=new Headers(init.headers); headers.set("authorization","Bearer "+token);
  if(init.body&&!headers.has("content-type")) headers.set("content-type","application/json");
  const result=await fetch(API_BASE+path,{...init,headers});
  const body=await result.json().catch(()=>({}));
  if(!result.ok){const msg=(body as any)?.errors?.[0]?.message;throw new Error(typeof msg==="string"?msg:"Deriv API request failed ("+result.status+")");}
  return body as any;
}
Bun.serve<{upstream:WebSocket|null;pending:any[]}>({
  port:Number(Bun.env.PORT||3000),
  websocket:{
    open(ws){
      const upstream=new WebSocket("wss://ws.derivws.com/websockets/v3?app_id=1089"); ws.data.upstream=upstream;
      upstream.addEventListener("open",()=>{for(const msg of ws.data.pending.splice(0))upstream.send(msg);});
      upstream.addEventListener("message",e=>{if(ws.readyState===WebSocket.OPEN)ws.send(e.data);});
      upstream.addEventListener("close",e=>{if(ws.readyState===WebSocket.OPEN)ws.close(1011,"Deriv market feed closed ("+e.code+")");});
      upstream.addEventListener("error",()=>{if(ws.readyState===WebSocket.OPEN)ws.close(1011,"Deriv market upstream error");});
    },
    message(ws,msg){const u=ws.data.upstream;if(u&&u.readyState===WebSocket.OPEN)u.send(msg);else if(ws.data.pending.length<50)ws.data.pending.push(msg);},
    close(ws){const u=ws.data.upstream;if(u&&u.readyState<WebSocket.CLOSING)u.close();}
  },
  async fetch(req,server){
    cleanExpired(); const url=new URL(req.url); const origin=req.headers.get("origin")||"";
    if(origin&&origin!==FRONTEND_ORIGIN)return response({error:"Origin not allowed"},403);
    if(req.method==="OPTIONS")return new Response(null,{status:204,headers:{
      "access-control-allow-origin":FRONTEND_ORIGIN,"access-control-allow-methods":"GET, POST, OPTIONS",
      "access-control-allow-headers":"Content-Type, X-Deriv-Session","vary":"Origin"}});
    if(url.pathname==="/market"&&req.headers.get("upgrade")?.toLowerCase()==="websocket"){
      return server.upgrade(req,{data:{upstream:null,pending:[]}})?undefined:new Response("Market WebSocket upgrade failed",{status:400});
    }
    if(url.pathname==="/health"&&req.method==="GET")return response({ok:true,service:"deriv-account-api",status:"online"});
    if(url.pathname==="/api/status"&&req.method==="GET")return response({
      backend:"online",derivOAuthConfigured:Boolean(Bun.env.DERIV_CLIENT_ID&&Bun.env.DERIV_REDIRECT_URI),
      clientIdConfigured:Boolean(Bun.env.DERIV_CLIENT_ID),redirectUriConfigured:Boolean(Bun.env.DERIV_REDIRECT_URI),
      authenticationMode:"OAuth 2.0 Authorization Code + PKCE",accessTokenStored:"server memory only; expires with OAuth token or service restart",
      tradingEnabled:false,nextRequirement:"Connect the Deriv account and verify account data before enabling purchases."
    });
    if(url.pathname==="/oauth/start"&&req.method==="GET"){
      const clientId=Bun.env.DERIV_CLIENT_ID,redirectUri=Bun.env.DERIV_REDIRECT_URI;
      if(!clientId||!redirectUri)return new Response("Deriv OAuth is not configured yet. Set DERIV_CLIENT_ID and DERIV_REDIRECT_URI in Railway.",{status:503,headers:{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"}});
      const state=randomToken(24),verifier=randomToken(48);
      oauthAttempts.set(state,{verifier,expiresAt:Date.now()+10*60*1000});
      const challenge=await pkceChallenge(verifier),auth=new URL(AUTH_BASE+"/oauth2/auth");
      auth.searchParams.set("response_type","code");auth.searchParams.set("client_id",clientId);
      auth.searchParams.set("redirect_uri",redirectUri);auth.searchParams.set("scope","trade");
      auth.searchParams.set("state",state);auth.searchParams.set("code_challenge",challenge);auth.searchParams.set("code_challenge_method","S256");
      return new Response(null,{status:302,headers:{location:auth.toString(),"cache-control":"no-store"}});
    }
    if(url.pathname==="/oauth/callback"&&req.method==="GET"){
      const code=url.searchParams.get("code"),state=url.searchParams.get("state"),oauthError=url.searchParams.get("error");
      if(oauthError)return Response.redirect(FRONTEND_HOME+"#deriv_auth_error="+encodeURIComponent(oauthError),302);
      if(!code||!state)return new Response("Missing OAuth code or state. Return to the analyzer and try Connect again.",{status:400});
      const attempt=oauthAttempts.get(state);oauthAttempts.delete(state);
      if(!attempt||attempt.expiresAt<=Date.now())return Response.redirect(FRONTEND_HOME+"#deriv_auth_error=state_expired",302);
      try{
        const form=new URLSearchParams({grant_type:"authorization_code",client_id:Bun.env.DERIV_CLIENT_ID||"",code,code_verifier:attempt.verifier,redirect_uri:Bun.env.DERIV_REDIRECT_URI||""});
        const tr=await fetch(AUTH_BASE+"/oauth2/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded","accept":"application/json"},body:form.toString()});
        const body=await tr.json().catch(()=>({})) as any;
        if(!tr.ok||typeof body.access_token!=="string")return Response.redirect(FRONTEND_HOME+"#deriv_auth_error=token_exchange_failed",302);
        const sessionId=randomToken(32),expiresIn=Math.min(Number(body.expires_in)||3600,3600);
        sessions.set(sessionId,{accessToken:body.access_token,expiresAt:Date.now()+expiresIn*1000});
        return Response.redirect(FRONTEND_HOME+"#deriv_session="+sessionId,302);
      }catch{return Response.redirect(FRONTEND_HOME+"#deriv_auth_error=callback_failed",302);}
    }
    if(url.pathname==="/api/logout"&&req.method==="POST"){
      sessions.delete(req.headers.get("x-deriv-session")||"");return response({ok:true,authenticated:false});
    }
    if(url.pathname==="/api/accounts"&&req.method==="GET"){
      const session=sessionFor(req);if(!session)return response({error:"Session expired. Connect to Deriv again."},401);
      try{
        const result=await derivRequest("/trading/v1/options/accounts",session.accessToken);
        const accounts=Array.isArray(result.data)?result.data:[];
        const safe=accounts.map((a:any)=>({account_id:a.account_id??a.id??null,account_type:a.account_type??a.type??null,currency:a.currency??null,balance:a.balance??null,is_virtual:a.is_virtual??null,status:a.status??null})).filter((a:any)=>a.account_id);
        return response({accounts:safe});
      }catch(error){return response({error:error instanceof Error?error.message:"Could not load Deriv accounts."},502);}
    }
    if(url.pathname==="/api/otp"&&req.method==="POST"){
      const session=sessionFor(req);if(!session)return response({error:"Session expired. Connect to Deriv again."},401);
      let body:any;try{body=await req.json();}catch{return response({error:"Invalid JSON body."},400);}
      const accountId=typeof body.accountId==="string"?body.accountId:"";
      if(!accountId||!/^[A-Za-z0-9_-]{4,64}$/.test(accountId))return response({error:"Invalid account ID."},400);
      try{
        const all=await derivRequest("/trading/v1/options/accounts",session.accessToken);
        const list=Array.isArray(all.data)?all.data:[],account=list.find((a:any)=>String(a.account_id??a.id)===accountId);
        if(!account)return response({error:"This account does not belong to the authenticated Deriv user."},403);
        const type=String(account.account_type??account.type??"").toLowerCase();
        const virtual=account.is_virtual===true||account.is_virtual===1||account.is_virtual==="1"||type.includes("demo")||type.includes("virtual")||/^VRTC/i.test(accountId);
        const path=virtual?"/trading/v1/options/ws/demo?otp=":"/trading/v1/options/ws/real?otp=";
        const result=await derivRequest("/trading/v1/options/accounts/"+encodeURIComponent(accountId)+"/otp",session.accessToken,{method:"POST"});
        const wsUrl=result?.data?.url;
        if(typeof wsUrl!=="string"||!wsUrl.startsWith("wss://api.derivws.com"+path))return response({error:"Deriv did not return the expected authenticated WebSocket URL. No trade was placed."},502);
        return response({url:wsUrl,accountId,accountType:virtual?"demo":"live",expiresInSeconds:120,tradingEnabled:true});
      }catch(error){return response({error:error instanceof Error?error.message:"Could not start account session."},502);}
    }
    return response({error:"Not found"},404);
  }
});
