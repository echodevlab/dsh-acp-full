// src/invariant.ts
var PACKAGE_NAME = "dsh-acp-full";
var name = "dsh-acp-full-invariant";
var inject = ["invariants"];
var install = () => {};
var apply = (ctx) => Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install));
export {
  apply,
  inject,
  name
};

//# debugId=332A19D2ADE5FDE264756E2164756E21
