/**
 * @file tests/unit/utils/api-playground.test.ts
 * @description Unit tests for the admin API playground query builders: equivalent
 * GraphQL query generation and REST URL/filter construction.
 *
 * Features:
 * - PascalCase GraphQL root fields and real argument names
 * - GraphQL syntax/schema validation and filter-row deduplication
 * - REST path targeting the documented collection list endpoint
 * - Filter query-string round-trips through parseCollectionQueryParams
 */

import { describe, expect, it } from "vitest";
import { buildSchema, parse, validate } from "graphql";
import {
  buildCollectionGraphqlQuery,
  createCleanTypeName,
} from "@src/utils/api-playground/graphql-query";
import {
  buildCollectionRestPath,
  buildCollectionRestUrl,
  buildFilterSearchParams,
  type PlaygroundFilterRow,
} from "@utils/api-playground/rest-query-url";
import { parseCollectionQueryParams } from "@utils/api-params";
import { ENDPOINT_PERMISSIONS } from "@src/routes/api/[...path]/endpoint-permissions";

describe("api-playground-graphql-query", () => {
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
});

describe("api-playground-rest-url", () => {
  /** Decode a built URL the way the collections handler does. */
  function parseBuiltUrl(url: string) {
    const parsed = new URL(url, "http://localhost");
    return {
      pathname: parsed.pathname,
      search: parsed.search,
      params: parseCollectionQueryParams(parsed.searchParams),
    };
  }

  const row = (
    field: string,
    operator: PlaygroundFilterRow["operator"],
    value: string,
  ): PlaygroundFilterRow => ({ field, operator, value });

  describe("buildCollectionRestPath", () => {
    it("targets the documented collection list endpoint", () => {
      expect(buildCollectionRestPath("posts")).toBe("/api/collections/posts");
    });

    it("does not append the /entries suffix the dispatcher reads as an entry id", () => {
      expect(buildCollectionRestPath("posts")).not.toContain("/entries");
    });

    it("encodes the collection id and rejects an empty one", () => {
      expect(buildCollectionRestPath("blog posts")).toBe("/api/collections/blog%20posts");
      expect(() => buildCollectionRestPath("  ")).toThrow();
    });

    it("targets a namespace the dispatcher actually maps (no fail-closed 403)", () => {
      const segments = buildCollectionRestPath("posts").split("/").filter(Boolean);

      expect(segments).toEqual(["api", "collections", "posts"]);
      // The singular `/api/collection/{id}/{entryId}` namespace some surfaces still
      // advertise is not in the map — the dispatcher rejects it fail-closed.
      expect(ENDPOINT_PERMISSIONS).toHaveProperty(segments[1]);
      expect(ENDPOINT_PERMISSIONS).not.toHaveProperty("collection");
    });
  });

  describe("buildFilterSearchParams", () => {
    it("always states the operator, so a row says exactly which comparison it means", () => {
      const params = buildFilterSearchParams([row("status", "eq", "published")]);
      expect([...params.keys()]).toEqual(["filter[status][eq]"]);
      expect(params.get("filter[status][eq]")).toBe("published");
    });

    it("keeps one entry per row and drops blank rows", () => {
      const params = buildFilterSearchParams([
        row("status", "eq", "published"),
        row("title", "contains", "hello"),
        row("author", "eq", "   "),
        row("   ", "eq", "nobody"),
      ]);
      expect([...params.keys()]).toEqual(["filter[status][eq]", "filter[title][contains]"]);
    });

    it("keeps two operators on the same field", () => {
      const params = buildFilterSearchParams([
        row("createdAt", "gt", "2026-01-01"),
        row("createdAt", "lt", "2026-12-31"),
      ]);
      expect([...params.keys()]).toEqual(["filter[createdAt][gt]", "filter[createdAt][lt]"]);
    });
  });

  describe("buildCollectionRestUrl", () => {
    it("carries the filter, sort, limit and offset the caller set", () => {
      const url = buildCollectionRestUrl({
        collectionId: "posts",
        filters: [row("status", "eq", "published")],
        sortField: "createdAt",
        sortOrder: "desc",
        limit: 20,
      });

      const built = parseBuiltUrl(url);
      expect(built.pathname).toBe("/api/collections/posts");
      expect(built.params.filter).toEqual({ status: { $eq: "published" } });
      expect(built.params.sortField).toBe("createdAt");
      expect(built.params.sortDirection).toBe("desc");
      expect(built.params.limit).toBe(20);
      expect(built.params.offset).toBe(0);
    });

    it("round-trips every operator the filter row offers", () => {
      const built = parseBuiltUrl(
        buildCollectionRestUrl({
          collectionId: "posts",
          filters: [
            row("status", "eq", "published"),
            row("status", "ne", "archived"),
            row("title", "contains", "hello world"),
            row("views", "gt", "10"),
            row("views", "lt", "1000"),
            row("tags", "in", "news, docs"),
          ],
        }),
      );

      // Operator names travel as the `$` form the query layer implements — see
      // tests/unit/api/playground-filter-pipeline.test.ts for the proof that these
      // reach the adapter and the driver as real comparisons.
      expect(built.params.filter).toEqual({
        status: { $eq: "published", $ne: "archived" },
        title: { $contains: "hello world" },
        views: { $gt: "10", $lt: "1000" },
        tags: { $in: ["news", "docs"] },
      });
    });

    it("keeps ascending sorts ascending", () => {
      const built = parseBuiltUrl(
        buildCollectionRestUrl({
          collectionId: "posts",
          filters: [row("status", "eq", "published")],
          sortField: "title",
          sortOrder: "asc",
        }),
      );
      expect(built.params.sortField).toBe("title");
      expect(built.params.sortDirection).toBe("asc");
    });

    it("sends offset, which the parser reads, instead of skip", () => {
      const url = buildCollectionRestUrl({ collectionId: "posts", offset: 40 });
      expect(url).toContain("offset=40");
      expect(url).not.toContain("skip=");
      expect(parseBuiltUrl(url).params.offset).toBe(40);
    });

    it("omits the query string when nothing is set", () => {
      expect(buildCollectionRestUrl({ collectionId: "posts" })).toBe("/api/collections/posts");
    });

    it("encodes values so the filter survives special characters", () => {
      const built = parseBuiltUrl(
        buildCollectionRestUrl({
          collectionId: "posts",
          filters: [row("title", "contains", "a&b=c[d]")],
        }),
      );
      expect(built.params.filter).toEqual({ title: { $contains: "a&b=c[d]" } });
    });

    it("is a pure builder: deterministic and does not mutate the filter rows", () => {
      // The playground fetches once per "Run" click from this URL; nothing here
      // schedules a request per keystroke.
      const filters = [row("status", "eq", "published")];
      const input = { collectionId: "posts", filters } as const;

      expect(buildCollectionRestUrl(input)).toBe(buildCollectionRestUrl(input));
      expect(filters).toEqual([{ field: "status", operator: "eq", value: "published" }]);
    });
  });
});
