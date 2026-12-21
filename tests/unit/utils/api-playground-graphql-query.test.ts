/**
 * @file tests/unit/utils/api-playground-graphql-query.test.ts
 * @description Regression tests for the admin Visual Query Builder's
 * "Equivalent GraphQL" generator.
 *
 * It used to emit `post(filter: { ... } sort: { createdAt: DESC } ...)` but
 * the schema exposes PascalCase collection roots (`Post`) and accepts `where`
 * (JSON), `orderBy` ("field:asc|desc"), `limit` and `skip`.
 */

import { describe, expect, it } from "vitest";
import { buildSchema, parse, validate } from "graphql";
import {
  buildCollectionGraphqlQuery,
  createCleanTypeName,
} from "@src/utils/api-playground/graphql-query";

const schema = buildSchema(`
  scalar JSON

  type Post {
    _id: String
    status: String
    createdAt: String
    updatedAt: String
  }

  type Query {
    Post(
      pagination: JSON
      limit: Int
      page: Int
      skip: Int
      locale: String
      where: JSON
      orderBy: String
      take: Int
    ): [Post]
  }
`);

describe("buildCollectionGraphqlQuery", () => {
  it("uses the PascalCase root field and real argument names", () => {
    const query = buildCollectionGraphqlQuery({
      collectionId: "post",
      collectionName: "Post",
      sortField: "createdAt",
      sortOrder: "desc",
      limit: 20,
      skip: 0,
      filters: [],
    });

    expect(query).toContain("query GetPostEntries {");
    expect(query).toContain("  Post(");
    expect(query).toContain('orderBy: "createdAt:desc"');
    expect(query).toContain("limit: 20");
    expect(query).toContain("skip: 0");
    expect(query).not.toContain("filter:");
    expect(query).not.toContain("sort:");
    expect(query).not.toMatch(/\n\s+post\(/);
  });

  it("produces syntactically valid GraphQL that validates against the schema", () => {
    const query = buildCollectionGraphqlQuery({
      collectionId: "post",
      collectionName: "Post",
      filters: [
        { id: "1", field: "status", operator: "eq", value: 'published"draft' },
        { id: "2", field: "status", operator: "eq", value: "ignored-duplicate" },
        { id: "3", field: "title", operator: "contains", value: "hello" },
        { id: "4", field: "views", operator: "in", value: "1, 2,3" },
        { id: "5", field: "bad field", operator: "eq", value: "skip-me" },
      ],
      sortField: "createdAt",
      sortOrder: "asc",
      limit: 10,
      skip: 20,
    });

    const errors = validate(schema, parse(query));
    expect(errors).toEqual([]);
    expect(query).toContain(
      'where: { status: { eq: "published\\"draft" }, title: { contains: "hello" }, views: { in: ["1", "2", "3"] } }',
    );
    expect(query).toContain('orderBy: "createdAt:asc"');
    expect(query).not.toContain("ignored-duplicate");
    expect(query).not.toContain("skip-me");
  });

  it("pascal-cases the root field from collection metadata", () => {
    expect(createCleanTypeName({ _id: "post", name: "Post" })).toBe("Post");
    expect(createCleanTypeName({ _id: "posts", name: "posts" })).toBe("Posts");
    expect(createCleanTypeName({ _id: "team-members", name: "TeamMembers" })).toBe("TeamMembers");

    const query = buildCollectionGraphqlQuery({
      collectionId: "posts",
      collectionName: "posts",
      filters: [],
      limit: 20,
      skip: 0,
    });
    expect(query).toContain("query GetPostsEntries {");
    expect(query).toContain("  Posts(");
  });

  it("omits `where` when no filter rows have values", () => {
    const query = buildCollectionGraphqlQuery({
      collectionId: "post",
      collectionName: "Post",
      filters: [{ id: "1", field: "title", operator: "contains", value: "  " }],
      limit: 20,
      skip: 0,
    });

    expect(query).not.toContain("where:");
    expect(parse(query)).toBeDefined();
  });
});
