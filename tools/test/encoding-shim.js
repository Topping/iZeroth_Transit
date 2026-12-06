'use strict';
// encoding-shim.js - C_EncodingUtil (DecodeBase64, DecompressString) and Enum.CompressionMethod for
// fengari states, on Node's zlib/Buffer, so Core/NavEngine.lua decodes packs in tests as it does in game.

const zlib = require('zlib');
const { lua, to_luastring } = require('fengari');

const METHOD = { Deflate: 0, Zlib: 1, Gzip: 2 };

function argBytes(L, i) {
  if (lua.lua_type(L, i) !== lua.LUA_TSTRING) return null;
  return Buffer.from(lua.lua_tolstring(L, i));
}

function pushBytes(L, buf) {
  if (!buf) { lua.lua_pushnil(L); return 1; }
  lua.lua_pushstring(L, new Uint8Array(buf));
  return 1;
}

// installs the shim globals into a harness state from lua-harness.js newState()
function installEncodingShim(h) {
  const L = h.L;
  lua.lua_newtable(L);
  lua.lua_pushjsfunction(L, (L2) => {
    const b = argBytes(L2, 1);
    if (!b) return pushBytes(L2, null);
    return pushBytes(L2, Buffer.from(b.toString('latin1'), 'base64'));
  });
  lua.lua_setfield(L, -2, to_luastring('DecodeBase64'));
  lua.lua_pushjsfunction(L, (L2) => {
    const b = argBytes(L2, 1);
    const m = lua.lua_tointeger(L2, 2);
    if (!b) return pushBytes(L2, null);
    try {
      const out = m === METHOD.Deflate ? zlib.inflateRawSync(b) : m === METHOD.Gzip ? zlib.gunzipSync(b) : zlib.inflateSync(b);
      return pushBytes(L2, out);
    } catch (e) {
      return pushBytes(L2, null);
    }
  });
  lua.lua_setfield(L, -2, to_luastring('DecompressString'));
  lua.lua_setglobal(L, to_luastring('C_EncodingUtil'));
  h.exec(`Enum = Enum or {}; Enum.CompressionMethod = { Deflate = ${METHOD.Deflate}, Zlib = ${METHOD.Zlib}, Gzip = ${METHOD.Gzip} }`);
  return h;
}

module.exports = { installEncodingShim, METHOD };
