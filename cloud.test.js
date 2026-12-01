const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

globalThis.ORBIT_CONFIG = { supabaseUrl: "", supabaseAnonKey: "" };
require("./cloud.js");
const cloud = globalThis.OrbitCloud;

test("keeps leaderboard unavailable when cloud configuration is missing", async function () {
  assert.equal(cloud.configured, false);
  await assert.rejects(cloud.getLeaderboard(), /not configured/);
  assert.equal(await cloud.recordSession({ completedAt: Date.now(), duration: 60000 }), null);
});

test("preserves local Gemini endpoint when cloud configuration is absent", async function () {
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  let requestBody = null;
  globalThis.fetch = async function (url, options) {
    requestUrl = url;
    requestBody = JSON.parse(options.body);
    return new Response(JSON.stringify({ text: "A local coach reply." }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  try {
    const answer = await cloud.coach("Help me focus", { status: "idle" }, []);
    assert.equal(answer, "A local coach reply.");
    assert.equal(requestUrl, "/api/coach");
    assert.equal(requestBody.message, "Help me focus");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("requires an email account instead of creating an anonymous Supabase session", async function () {
  let anonymousSignInAttempted = false;
  let rpcCalled = false;
  let session = null;
  const client = {
    auth: {
      getSession: async function () {
        return { data: { session: session }, error: null };
      },
      signInAnonymously: async function () {
        anonymousSignInAttempted = true;
        return { data: { session: { access_token: "anonymous-session" } }, error: null };
      }
    },
    rpc: async function () {
      rpcCalled = true;
      return { data: true, error: null };
    }
  };
  const context = {
    ORBIT_CONFIG: { supabaseUrl: "https://example.supabase.co", supabaseAnonKey: "public-test-key" },
    supabase: { createClient: function () { return client; } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "cloud.js"), "utf8"), context);

  await assert.rejects(context.OrbitCloud.joinLeaderboard("OrbitLearner"), /Sign in with your email/);
  await assert.rejects(context.OrbitCloud.resetLeaderboard(), /Sign in with your email/);
  session = { user: { id: "guest-1", is_anonymous: true } };
  await assert.rejects(context.OrbitCloud.joinLeaderboard("OrbitLearner"), /Sign in with your email/);
  await assert.rejects(context.OrbitCloud.resetLeaderboard(), /Sign in with your email/);

  assert.equal(anonymousSignInAttempted, false);
  assert.equal(rpcCalled, false);
});

test("sends friend actions through authenticated Supabase RPCs", async function () {
  const calls = [];
  const client = {
    auth: {
      getSession: async function () {
        return { data: { session: { access_token: "test-session", user: { email: "friend@example.com", is_anonymous: false } } }, error: null };
      }
    },
    rpc: async function (name, args) {
      calls.push({ name: name, args: args || {} });
      return { data: true, error: null };
    }
  };
  const context = {
    ORBIT_CONFIG: {
      supabaseUrl: "https://example.supabase.co",
      supabaseAnonKey: "public-test-key"
    },
    supabase: { createClient: function () { return client; } }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "cloud.js"), "utf8"), context);

  await context.OrbitCloud.getMyFriends();
  await context.OrbitCloud.addFriend("ABCDEF123456");
  await context.OrbitCloud.respondFriendRequest("ABCDEF123456", true);
  await context.OrbitCloud.removeFriend("ABCDEF123456");

  assert.equal(JSON.stringify(calls), JSON.stringify([
    { name: "get_my_friends", args: {} },
    { name: "add_friend", args: { p_friend_code: "ABCDEF123456" } },
    { name: "respond_friend_request", args: { p_friend_code: "ABCDEF123456", p_accept: true } },
    { name: "remove_friend", args: { p_friend_code: "ABCDEF123456" } }
  ]));
});

test("sends leaderboard resets through the authenticated reset RPC", async function () {
  const calls = [];
  const client = {
    auth: {
      getSession: async function () {
        return {
          data: { session: { access_token: "test-session", user: { email: "asersahem20111@gmail.com", is_anonymous: false } } },
          error: null
        };
      }
    },
    rpc: async function (name, args) {
      calls.push({ name: name, args: args || {} });
      return { data: { removed_from_leaderboard: 3 }, error: null };
    }
  };
  const context = {
    ORBIT_CONFIG: {
      supabaseUrl: "https://example.supabase.co",
      supabaseAnonKey: "public-test-key"
    },
    supabase: { createClient: function () { return client; } }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "cloud.js"), "utf8"), context);

  const result = await context.OrbitCloud.resetLeaderboard();

  assert.equal(JSON.stringify(calls), JSON.stringify([
    { name: "reset_leaderboard", args: {} }
  ]));
  assert.equal(result.removed_from_leaderboard, 3);
});

test("explains local Turnstile domain errors without resetting a failed widget", async function () {
  let linkAttempted = false;
  let widgetRemoved = false;
  const client = {
    auth: {
      signInWithOtp: async function () {
        linkAttempted = true;
        return { data: {}, error: null };
      }
    }
  };
  const context = {
    ORBIT_CONFIG: {
      supabaseUrl: "https://example.supabase.co",
      supabaseAnonKey: "public-test-key",
      turnstileSiteKey: "public-turnstile-site-key"
    },
    location: { hostname: "127.0.0.1", origin: "http://127.0.0.1:8000", pathname: "/" },
    supabase: { createClient: function () { return client; } },
    turnstile: {
      render: function (_container, options) {
        queueMicrotask(function () { options["error-callback"]("110200"); });
        return "widget-id";
      },
      remove: function () {
        widgetRemoved = true;
        throw new Error("Nothing to reset found for provided container.");
      }
    },
    document: {
      createElement: function () {
        return {
          setAttribute: function () {},
          querySelector: function () { return { addEventListener: function () {} }; },
          remove: function () {}
        };
      },
      body: { appendChild: function () {} }
    },
    Promise: Promise,
    queueMicrotask: queueMicrotask
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "cloud.js"), "utf8"), context);

  await assert.rejects(
    context.OrbitCloud.sendEmailLink("focus@example.com"),
    /Local email sign-in is blocked.*allowed hostnames/
  );
  assert.equal(widgetRemoved, false);
  assert.equal(linkAttempted, false);
});

test("sends passwordless email links and keeps account statistics available", async function () {
  const calls = [];
  let linkRequest;
  const session = { user: { id: "account-1", email: "focus@example.com", is_anonymous: false } };
  const client = {
    auth: {
      getSession: async function () { return { data: { session: session }, error: null }; },
      signInWithOtp: async function (value) {
        linkRequest = value;
        return { data: { user: null, session: null }, error: null };
      },
      signOut: async function () { return { error: null }; }
    },
    rpc: async function (name, args) {
      calls.push({ name: name, args: args || {} });
      return { data: name === "get_my_stats" ? { completed_sessions: 3 } : { display_name: "OrbitLearner" }, error: null };
    }
  };
  const context = {
    ORBIT_CONFIG: {
      supabaseUrl: "https://example.supabase.co",
      supabaseAnonKey: "public-test-key",
      turnstileSiteKey: "public-turnstile-site-key"
    },
    location: { origin: "https://orbit.example", pathname: "/app/" },
    supabase: { createClient: function () { return client; } },
    turnstile: {
      render: function (_container, options) {
        queueMicrotask(function () { options.callback("captcha-code-token"); });
        return "widget-id";
      },
      remove: function () {}
    },
    document: {
      createElement: function () {
        return {
          setAttribute: function () {},
          querySelector: function () { return { addEventListener: function () {} }; },
          remove: function () {}
        };
      },
      body: { appendChild: function () {} }
    },
    Promise: Promise,
    queueMicrotask: queueMicrotask
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "cloud.js"), "utf8"), context);

  await context.OrbitCloud.sendEmailLink("focus@example.com");
  assert.equal(linkRequest.email, "focus@example.com");
  assert.equal(linkRequest.options.shouldCreateUser, true);
  assert.equal(linkRequest.options.captchaToken, "captcha-code-token");
  assert.equal(linkRequest.options.emailRedirectTo, "https://orbit.example/app/");
  assert.equal((await context.OrbitCloud.getAuthSession()).user.id, "account-1");
  await context.OrbitCloud.updateProfile("OrbitLearner");
  assert.equal((await context.OrbitCloud.getMyStats()).completed_sessions, 3);
  await context.OrbitCloud.signOut();
  assert.equal(JSON.stringify(calls), JSON.stringify([
    { name: "update_profile", args: { p_display_name: "OrbitLearner" } },
    { name: "get_my_stats", args: {} }
  ]));
});

test("shares one in-flight sign-in request instead of issuing duplicate CAPTCHA requests", async function () {
  let renderCount = 0;
  let linkRequestCount = 0;
  let finishLinkRequest;
  const pendingLinkRequest = new Promise(function (resolve) {
    finishLinkRequest = resolve;
  });
  const client = {
    auth: {
      signInWithOtp: function () {
        linkRequestCount += 1;
        return pendingLinkRequest;
      }
    }
  };
  const context = {
    ORBIT_CONFIG: {
      supabaseUrl: "https://example.supabase.co",
      supabaseAnonKey: "public-test-key",
      turnstileSiteKey: "public-turnstile-site-key"
    },
    location: { origin: "https://orbit.example", pathname: "/" },
    supabase: { createClient: function () { return client; } },
    turnstile: {
      render: function (_container, options) {
        renderCount += 1;
        queueMicrotask(function () { options.callback("single-use-token"); });
        return "widget-id";
      },
      remove: function () {}
    },
    document: {
      createElement: function () {
        return {
          setAttribute: function () {},
          querySelector: function () { return { addEventListener: function () {} }; },
          remove: function () {}
        };
      },
      body: { appendChild: function () {} }
    },
    Promise: Promise,
    queueMicrotask: queueMicrotask
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "cloud.js"), "utf8"), context);

  const firstRequest = context.OrbitCloud.sendEmailLink("focus@example.com");
  const secondRequest = context.OrbitCloud.sendEmailLink("focus@example.com");
  await new Promise(function (resolve) { setImmediate(resolve); });

  assert.equal(renderCount, 1);
  assert.equal(linkRequestCount, 1);
  finishLinkRequest({ data: { sent: true }, error: null });
  assert.deepEqual(await Promise.all([firstRequest, secondRequest]), [
    { sent: true },
    { sent: true }
  ]);
});
