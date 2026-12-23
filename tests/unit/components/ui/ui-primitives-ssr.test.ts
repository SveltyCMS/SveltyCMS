/**
 * @vitest-environment node
 * @file tests/unit/components/ui/ui-primitives-ssr.test.ts
 * @description SSR tests for the core Svelte 5 UI primitives: Badge, Card, Button, Input.
 *
 * Features:
 * - Badge default/success variant tokens
 * - Card structure, admin token class, and extra class forwarding
 * - Button renders without throwing across props (href, disabled, loading, size, variant, no children)
 * - Input types, label linkage, error ARIA, disabled, placeholder, required
 */
import { describe, it, expect } from "vitest";
import { render } from "svelte/server";
import Badge from "@src/components/ui/badge.svelte";
import Card from "@src/components/ui/card.svelte";
import Button from "@src/components/ui/button.svelte";
import InputSsrWrapper from "./input-ssr-wrapper.svelte";

describe("Badge component (SSR)", () => {
  it("renders correctly with default primary variant", () => {
    const { body } = render(Badge, {});
    expect(body).toContain("preset-filled-primary-500");
    expect(body).toContain("rounded-full");
  });

  it("applies success variant", () => {
    const { body } = render(Badge, { props: { variant: "success" } });
    expect(body).toContain("preset-filled-success-500");
  });
});

describe("Card component (SSR)", () => {
  it("renders basic structure", () => {
    const { body } = render(Card, {});
    expect(body).toContain("card");
    expect(body).toContain("bg-(--admin-bg-card)");
  });

  it("accepts additional classes", () => {
    const { body } = render(Card, { props: { class: "custom-class" } });
    expect(body).toContain("custom-class");
  });
});

describe("Button (SSR)", () => {
  it("renders without throwing", () => {
    expect(() => render(Button, { props: { children: "Click" } })).not.toThrow();
  });

  it("renders without throwing with href", () => {
    expect(() => render(Button, { props: { href: "/dash", children: "Go" } })).not.toThrow();
  });

  it("renders without throwing with disabled", () => {
    expect(() => render(Button, { props: { disabled: true, children: "Nope" } })).not.toThrow();
  });

  it("renders without throwing with loading", () => {
    expect(() => render(Button, { props: { loading: true, children: "Wait" } })).not.toThrow();
  });

  it("renders without throwing with size lg", () => {
    expect(() => render(Button, { props: { size: "lg", children: "Big" } })).not.toThrow();
  });

  it("renders without throwing with variant outline", () => {
    expect(() => render(Button, { props: { variant: "outline", children: "Out" } })).not.toThrow();
  });

  it("renders without throwing without children", () => {
    expect(() => render(Button, { props: {} })).not.toThrow();
  });
});

describe("Input (SSR)", () => {
  it("renders a text input", () => {
    const { body } = render(InputSsrWrapper, { props: { type: "text" } });
    expect(body).toContain("<input");
    expect(body).toContain('type="text"');
  });

  it("renders label linked to input", () => {
    const { body } = render(InputSsrWrapper, {
      props: { label: "Username", id: "user" },
    });
    expect(body).toContain("<label");
    expect(body).toContain("Username");
    expect(body).toContain('id="user"');
  });

  it("renders error with full ARIA linkage", () => {
    const { body } = render(InputSsrWrapper, {
      props: { id: "email", error: "Invalid email" },
    });
    expect(body).toContain("Invalid email");
    expect(body).toContain('aria-invalid="true"');
    expect(body).toContain('aria-describedby="email-error"');
    expect(body).toContain('role="alert"');
    expect(body).toContain("border-error");
  });

  it("renders password type", () => {
    const { body } = render(InputSsrWrapper, { props: { type: "password" } });
    expect(body).toContain('type="password"');
  });

  it("handles disabled state", () => {
    const { body } = render(InputSsrWrapper, { props: { disabled: true } });
    expect(body).toContain("disabled");
  });

  it("handles placeholder", () => {
    const { body } = render(InputSsrWrapper, {
      props: { placeholder: "Enter name" },
    });
    expect(body).toContain('placeholder="Enter name"');
  });

  it("handles required field", () => {
    const { body } = render(InputSsrWrapper, {
      props: { required: true, label: "Name" },
    });
    expect(body).toContain("required");
  });
});
