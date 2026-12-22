import { describe, it, expect, vi } from "vitest";

vi.mock("$app/environment", () => ({ dev: true, browser: false }));
vi.mock("$app/server", () => ({
  command: (_access: string, fn: Function) => fn,
  query: (_access: string, fn: Function) => fn,
}));
vi.mock("@src/routes/login/auth.remote", () => ({
  signIn: vi.fn(),
  signUp: vi.fn(),
  forgotPW: vi.fn(),
  resetPW: vi.fn(),
  prefetch: vi.fn(),
}));

import { actions } from "@src/routes/login/+page.server";

describe("login page server module", () => {
  it("exposes its form actions", () => {
    expect(actions?.signInOAuth).toBeTypeOf("function");
    expect(actions?.signInOAuthGithub).toBeTypeOf("function");
  });
});
