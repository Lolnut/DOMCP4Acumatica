// Copyright 2026 Hall Boys, Inc.
// Modified for the DOMCP4Acumatica fork.
// SPDX-License-Identifier: Apache-2.0

import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppEnv, AuthProps } from "./types/acumatica";
import { GETTER_TOOLS, paramsShape, runGetter } from "./tools/getter-registry";
import { WRITER_TOOLS, writerParamsShape, runWriter } from "./tools/writer-registry";
import { handleRunInquiry } from "./tools/generic-inquiries";
import { handleListEntities } from "./tools/entity-list";
import { handleDescribeEntity } from "./tools/entity-schema";
import { handleListGenericInquiries, handleDescribeInquiry } from "./tools/generic-inquiry-discovery";
import { handleClearCache } from "./tools/clear-cache";
import {
  handleSearchSchema,
  handleGetSchemaEntity,
  handleListSchemaEntities,
} from "./tools/schema-discovery";
import { handleExplainGiXml } from "./tools/gi-explain";
import { annotationsFor, giToolsEnabled, GI_TOOL_NAMES, writesEnabled } from "./tools/tool-annotations";
import { handleSearchDocs, handleGetDocSection } from "./tools/docs-tools";
import { indexExists, INDEX_KEYS } from "./lib/index-store";
import { AcumaticaApiError } from "./lib/acumatica-client";
import { RateLimitError, rateLimitEnvelope } from "./lib/rate-limiter";
import { track } from "./lib/in-flight";
import { redactFields, redactParamsForLog } from "./lib/redact";
import { logRedaction, logError, logRateLimit, logRecord } from "./lib/logger";
import { getConfig, resolveRateLimits } from "./lib/config";
import { ReauthRequiredError } from "./auth/acumatica-oauth";

/**
 * The MCP server for one request.
 *
 * The HTTP transport is stateless, so app.ts builds one of these per request,
 * for the user the bearer token belongs to. Nothing here may outlive the
 * request; anything shared (tokens, rate limits, caches) lives in `appEnv` or
 * in module-level state.
 */
export class AcumaticaMcpServer {
  readonly server = new McpServer({
    name: "mcp4acumatica",
    version: "0.57.0",
  });

  private readonly appEnv: AppEnv;
  private readonly props: AuthProps;
  /** Signs the user out of every MCP client. See callTool. */
  private readonly revokeUserGrants: (username: string) => Promise<void>;
  private redactPatterns?: string;
  private redactSkip?: string;

  constructor(
    appEnv: AppEnv,
    props: AuthProps,
    revokeUserGrants: (username: string) => Promise<void>
  ) {
    // Copied because init() sets rateLimits on it.
    this.appEnv = { ...appEnv };
    this.props = props;
    this.revokeUserGrants = revokeUserGrants;
  }

  /**
   * Every tool registered in init(), by name, so annotations and the
   * writes-disabled visibility rule can be applied in one place
   * (see applyToolPolicy / src/tools/tool-annotations.ts).
   */
  private registeredTools = new Map<string, RegisteredTool>();

  /** Thin wrapper over server.tool() that records the RegisteredTool by name. */
  private tool: McpServer["tool"] = ((...args: unknown[]) => {
    const registered = (this.server.tool as (...a: unknown[]) => RegisteredTool)(...args);
    this.registeredTools.set(args[0] as string, registered);
    return registered;
  }) as McpServer["tool"];

  async init() {
    // Stored settings win over environment variables. Read on every request, so
    // a change in the admin console applies to the next tool call.
    this.redactPatterns = await getConfig(this.appEnv.store, "redact_patterns", this.appEnv.REDACT_PATTERNS);
    this.redactSkip = await getConfig(this.appEnv.store, "redact_skip", this.appEnv.REDACT_SKIP);

    // Resolved once per request rather than once per Acumatica call.
    this.appEnv.rateLimits = await resolveRateLimits(this.appEnv.store, this.appEnv);

    // Register the 38 per-entity getter tools from the registry.
    // Each entry describes a path shape + optional $expand; the shared
    // `runGetter` handler does the actual work. Adding a new single-record
    // lookup = one entry in GETTER_TOOLS — no per-tool handler file or
    // per-tool `server.tool(...)` boilerplate.
    for (const spec of GETTER_TOOLS) {
      this.tool(
        spec.name,
        spec.description,
        paramsShape(spec.params),
        async (args: Record<string, string | undefined>) => {
          return this.callTool(
            () => runGetter(spec, this.appEnv, this.props.acumaticaUsername, args),
            spec.name,
            args
          );
        }
      );
    }

    // ── Write tools ───────────────────────────────────────────
    // Registry-driven, parallel to the getter loop. Each spec defines an
    // entity, an allowed-field list, and optional $expand. The shared
    // `runWriter` handler validates the payload, enforces the kill-switch,
    // performs the dry-run gate, and calls client.put(). Adding a new write
    // entity = one entry in WRITER_TOOLS — no per-tool handler file needed.
    for (const spec of WRITER_TOOLS) {
      this.tool(
        spec.name,
        spec.description,
        writerParamsShape(spec),
        async (args: Record<string, string | undefined>) => {
          return this.callTool(
            () => runWriter(
              spec,
              this.appEnv,
              this.props.acumaticaUsername,
              { payload: args.payload ?? "", confirm: args.confirm },
            ),
            spec.name,
            // Field names only: the write_mutation entry has the values, redacted by name.
            { payloadFields: payloadFieldNames(args.payload), confirm: args.confirm },
          );
        }
      );
    }

    // ── Utility / discovery tools ─────────────────────────────
    // These do more than a plain GET (cache, pagination envelope,
    // OData $metadata parse, cache invalidation), so they stay as
    // dedicated handlers.

    this.tool(
      "acumatica_run_inquiry",
      "Execute a Generic Inquiry (GI) exposed via OData in Acumatica and return filtered results. Use this for custom reports and cross-entity queries. Use acumatica_list_generic_inquiries to discover GI names and acumatica_describe_inquiry to get field schema before calling this tool. Some GIs take PARAMETERS (acumatica_list_generic_inquiries and acumatica_describe_inquiry show them): such a GI must be called with the `parameters` argument, and is refused without it.",
      {
        inquiryName: z
          .string()
          .describe("Generic Inquiry name as configured in Acumatica (e.g., 'ProjectBudgetSummary'). Names are arbitrary identifiers chosen when the GI was created — use acumatica_list_generic_inquiries to discover available names."),
        filterExpression: z
          .string()
          .optional()
          .describe("OData v4 $filter expression. Generic Inquiries use a DIFFERENT dialect from acumatica_list_entities (which is OData v3) — do NOT carry filter syntax between the two tools. Partial match: contains(Field,'needle') — field FIRST. substringof() does NOT exist here and fails with 'unknown function'. startswith(Field,'prefix') and endswith(Field,'suffix') work in both. tolower(Field)/toupper(Field) ARE supported here (unlike acumatica_list_entities). Dates are bare ISO-8601 instants with no prefix or quotes: \"CreatedOn gt 2024-01-01T00:00:00Z\" — the v3 form datetimeoffset'2024-01-01' is rejected. Numbers unquoted, strings single-quoted. Property names are the inquiry's RESULT-COLUMN CAPTIONS, which often differ from the underlying entity's field names, and are case-sensitive — call acumatica_describe_inquiry first if unsure. CALCULATED columns (marked 'calculated: true' by acumatica_describe_inquiry) cannot be filtered — Acumatica fails such filters with an empty response, so this tool refuses them up front; filter on stored columns (keys, dates, statuses, codes) and apply conditions on calculated columns to the returned rows yourself."),
        topN: z
          .coerce.number()
          .int()
          .min(1)
          .max(1000)
          .default(100)
          .describe("Maximum number of rows to return (default 100, max 1000). Do NOT paginate or make multiple calls to retrieve all records. If results are truncated, ask the user to narrow their query with filterExpression instead."),
        selectFields: z
          .string()
          .optional()
          .describe("Comma-separated field names to return (e.g., 'CustomerID,Balance')"),
        parameters: z
          .string()
          .optional()
          .describe("For a GI that takes parameters ONLY: a JSON object keyed by the parameter names acumatica_describe_inquiry reports, e.g. {\"Warehouse\":\"WHOLESALE\",\"StartDate\":\"2026-10-01\"}. Required parameters must have a value — ask the user rather than guess. Dates are YYYY-MM-DD (also accepted for date-time parameters; a full date-time needs an offset, e.g. 2026-10-01T00:00:00Z); booleans true/false. An optional parameter left out takes the inquiry's own default value (for example a default date range), which can narrow the results — the response lists which defaults applied; tell the user. Pass {} to run with every optional parameter at its default. Unknown names are refused. Omit this argument for GIs without parameters. Parameters are applied before filterExpression, which still works on top."),
      },
      async ({ inquiryName, filterExpression, topN, selectFields, parameters }) => {
        return this.callTool(
          () => handleRunInquiry(this.appEnv, this.props.acumaticaUsername, { inquiryName, filterExpression, topN, selectFields, parameters }),
          "acumatica_run_inquiry",
          { inquiryName, filterExpression, topN, selectFields, parameters }
        );
      }
    );

    const broadSearchHint = giToolsEnabled(this.appEnv.ACUMATICA_GI_TOOLS)
      ? "use a Generic Inquiry (acumatica_run_inquiry) for any broad search"
      : "tell the user that a broad search is not available";
    this.tool(
      "acumatica_list_entities",
      "List or search any Acumatica entity in the contract-based Default endpoint with filtering, sorting, and field selection. Use this to find records matching criteria (e.g., open invoices over $10,000, customers in a state, stock items below reorder point) or to look up an ID by name when calling an acumatica_get_* tool. IMPORTANT: Always pass filterExpression to scope queries — never retrieve all records from large entities (JournalTransaction, Invoice, Bill, Payment, etc.). Do NOT paginate by making multiple calls to fetch all data — if the response is truncated, ask the user to narrow their filter. Auth/role metadata entities (User, UserRole, Role) are intentionally blocked and will return an error. To discover available entity names, use the entityName from any acumatica_get_* tool, or call acumatica_describe_entity to verify a candidate name. NOTE: some complex document entities (PurchaseOrder, PhysicalInventoryCount, Shipment) cannot be server-side $filtered except by their key field — a broad/non-key filter (including substringof) either errors with a CannotOptimizeException or silently returns an empty set even when matching records exist. On these, filter by the key field for a single record (e.g. OrderNbr/ShipmentNbr eq '<value>' with topN=1), and " + broadSearchHint + ".",
      {
        entityName: z
          .string()
          .describe("Acumatica entity name (e.g., 'Customer', 'Invoice', 'SalesOrder', 'StockItem'). Bare entity name only — do not include a 'Default/' path prefix."),
        filterExpression: z
          .string()
          .optional()
          .describe("OData v3 $filter expression (e.g., \"Status eq 'Open' and Amount gt 10000\", \"CustomerClass eq 'LOCAL'\", \"Date gt datetimeoffset'2026-01-01'\"). For partial match use the BARE boolean function — substringof('needle', Field) (needle comes first), startswith(Field,'prefix'), or endswith(Field,'suffix'). Do NOT append `eq true`: write substringof('needle', Field), NOT substringof('needle', Field) eq true — Acumatica's parser silently returns an empty result set for the `eq true` form. Do NOT use contains() (v4 syntax) or wrap fields in toupper()/tolower() — Acumatica does not support these and returns a 500. Substring matching is case-insensitive, so pass the needle in any casing."),
        topN: z
          .coerce.number()
          .int()
          .min(1)
          .max(1000)
          .default(100)
          .describe("Maximum number of rows to return (default 100, max 1000). Do NOT paginate or make multiple calls to retrieve all records. If results are truncated, ask the user to narrow their query with filterExpression instead."),
        selectFields: z
          .string()
          .optional()
          .describe("Comma-separated field names to return (e.g., 'CustomerID,CustomerName,Status'). Some entities reject $select on certain fields and 500; the tool auto-retries without $select and returns a warning if that happens."),
        orderBy: z
          .string()
          .optional()
          .describe("OData $orderby expression (e.g., 'Amount desc', 'Date asc', 'CustomerName asc')"),
        expand: z
          .string()
          .optional()
          .describe("Comma-separated sub-entities to include (e.g., 'Details', 'MainContact,BillingContact'). Single-level only — nested paths like 'Details/Tax' or 'MainContact/UserInfo' are rejected. To pull deeper detail, call the matching acumatica_get_* tool on the related record."),
      },
      async ({ entityName, filterExpression, topN, selectFields, orderBy, expand }) => {
        return this.callTool(
          () => handleListEntities(this.appEnv, this.props.acumaticaUsername, { entityName, filterExpression, topN, selectFields, orderBy, expand }),
          "acumatica_list_entities",
          { entityName, filterExpression, topN, selectFields, orderBy, expand }
        );
      }
    );

    this.tool(
      "acumatica_describe_entity",
      "Describe the fields and structure of any Acumatica entity. Call this before acumatica_list_entities to discover available field names, types, and sub-entities for filtering, sorting, and selection. Schemas are cached for 24 hours — if an Acumatica administrator just added a custom field or modified the entity, call acumatica_clear_cache (target='schema:EntityName') first.",
      {
        entityName: z
          .string()
          .describe("Acumatica entity name (e.g., 'Customer', 'Invoice', 'SalesOrder', 'StockItem')"),
      },
      async ({ entityName }) => {
        return this.callTool(
          () => handleDescribeEntity(this.appEnv, this.props.acumaticaUsername, { entityName }),
          "acumatica_describe_entity",
          { entityName }
        );
      }
    );

    this.tool(
      "acumatica_list_generic_inquiries",
      "List all Generic Inquiries (GIs) exposed via OData in Acumatica. Returns inquiry names, and for GIs that take parameters, the parameter names (required ones marked). Use this to discover available GI names before calling acumatica_run_inquiry or acumatica_describe_inquiry.",
      {
        titleFilter: z
          .string()
          .optional()
          .describe("Optional partial name match to narrow results (case-insensitive contains)."),
        topN: z
          .coerce.number()
          .int()
          .min(1)
          .max(1000)
          .default(200)
          .describe("Maximum number of GIs to return (default 200, max 1000)"),
      },
      async ({ titleFilter, topN }) => {
        return this.callTool(
          () => handleListGenericInquiries(this.appEnv, this.props.acumaticaUsername, { titleFilter, topN }),
          "acumatica_list_generic_inquiries",
          { titleFilter, topN }
        );
      }
    );

    this.tool(
      "acumatica_describe_inquiry",
      "Returns the field schema for a Generic Inquiry (GI) exposed via OData. Field names and types are inferred from a single live sample row — types may be approximate (e.g. a column that is null in the sample reports as 'unknown'), and a GI that returns no rows yields an empty field list. Curated GIs return authoritative names/types instead, and mark calculated (expression) columns with 'calculated: true' — those columns CANNOT be used in a run_inquiry filterExpression. Use this before calling acumatica_run_inquiry to know which fields are available for filtering and selection. For a GI that takes parameters, also returns each parameter's name, type, whether it is required, and its default value — call this before running such a GI. For authoritative entity schemas (not GIs), use acumatica_describe_entity instead.",
      {
        inquiryName: z
          .string()
          .describe("Generic Inquiry name as configured in Acumatica (e.g., 'ProjectBudgetSummary'). Use acumatica_list_generic_inquiries to discover names."),
      },
      async ({ inquiryName }) => {
        return this.callTool(
          () => handleDescribeInquiry(this.appEnv, this.props.acumaticaUsername, { inquiryName }),
          "acumatica_describe_inquiry",
          { inquiryName }
        );
      }
    );

    this.tool(
      "acumatica_clear_cache",
      "Clear cached metadata (entity schemas, GI lists, GI field schemas). Use when an Acumatica administrator has changed customizations and cached schema data is stale. With no arguments, clears all cached metadata.",
      {
        target: z
          .string()
          .optional()
          .describe(
            "What to clear. Accepted values:\n" +
              "  - omitted        → clear everything\n" +
              "  - 'schemas'      → clear all entity schemas (bulk)\n" +
              "  - 'gi'           → clear the GI list + OData $metadata + GI tool registry + all per-GI inferred field schemas (bulk)\n" +
              "  - 'schema:<EntityName>'    → clear one entity schema (e.g. 'schema:Customer')\n" +
              "  - 'gi_schema:<InquiryName>' → clear one GI's inferred field schema (e.g. 'gi_schema:ProjectBudgetSummary')\n" +
              "Other strings are rejected. Note 'schemas' (plural, bulk) vs 'schema:Foo' (singular, specific)."
          ),
      },
      async ({ target }) => {
        return this.callTool(
          () => handleClearCache(this.appEnv, target),
          "acumatica_clear_cache",
          { target }
        );
      }
    );

    // ── Schema-knowledge tools ────────────────────────────────
    // Offline catalog/search over the schema index built from swagger.json
    // (scripts/build-schema-index.mjs → <data>/index). No tenant round-trip.
    // Registered only when the schema index is present, so a deploy without a
    // built index simply doesn't advertise tools that would error.
    if (await indexExists(this.appEnv, INDEX_KEYS.schema)) {
      this.tool(
        "acumatica_search_schema",
        "Search the Acumatica entity catalog (contract/OData API schema) by name/keyword and/or find which entities contain a given field. Use this to discover the right entity and its shape when building integrations or queries — it answers offline from your instance's API schema, with no record query. For authoritative live per-entity detail (including custom fields), follow up with acumatica_describe_entity.",
        {
          query: z
            .string()
            .optional()
            .describe("Entity name or keyword (e.g. 'tax', 'salesorder', 'inventory'). Matches entity names and module tags."),
          field: z
            .string()
            .optional()
            .describe("A field name to locate (e.g. 'CustomerID', 'TaxZoneID'). Returns entities containing a matching field. Partial matches allowed."),
          topN: z
            .coerce.number()
            .int()
            .min(1)
            .max(500)
            .default(25)
            .describe("Maximum number of matching entities to return (default 25)."),
        },
        async ({ query, field, topN }) => {
          return this.callTool(
            () => handleSearchSchema(this.appEnv, { query, field, topN }),
            "acumatica_search_schema",
            { query, field, topN }
          );
        }
      );

      this.tool(
        "acumatica_get_schema_entity",
        "Return the full schema for one Acumatica entity from the offline catalog: fields (name + type), available actions, and expandable sub-entities ($expand targets). Fast and tenant-free — use it to learn an entity's shape before calling acumatica_list_entities or an acumatica_get_* tool. Use acumatica_describe_entity instead when you need the authoritative live schema (e.g. to confirm a just-added custom field).",
        {
          entityName: z
            .string()
            .describe("Entity name (e.g. 'SalesOrder', 'Customer', 'StockItem'). Use acumatica_search_schema to find the exact name."),
        },
        async ({ entityName }) => {
          return this.callTool(
            () => handleGetSchemaEntity(this.appEnv, { entityName }),
            "acumatica_get_schema_entity",
            { entityName }
          );
        }
      );

      this.tool(
        "acumatica_list_schema_entities",
        "List the Acumatica entity catalog from the offline schema index, optionally filtered by a name/module prefix. Use this to browse what entities exist. Returns names + field counts; call acumatica_get_schema_entity for detail.",
        {
          namespace: z
            .string()
            .optional()
            .describe("Optional name/module prefix to filter by (e.g. 'Sales', 'Project', 'Inventory'). Omit to list everything."),
          topN: z
            .coerce.number()
            .int()
            .min(1)
            .max(500)
            .default(200)
            .describe("Maximum number of entities to return (default 200)."),
        },
        async ({ namespace, topN }) => {
          return this.callTool(
            () => handleListSchemaEntities(this.appEnv, { namespace, topN }),
            "acumatica_list_schema_entities",
            { namespace, topN }
          );
        }
      );
    }

    // ── Documentation-knowledge tools ─────────────────────────
    // Offline search + retrieval over the official Acumatica documentation
    // set (scripts/build-docs-index.mjs → <data>/index). The content is
    // licensed material the operator downloads with their own portal login;
    // it is served only to this server's authenticated users. Registered
    // only when the docs index is present. Both tools skip field redaction
    // (vendor documentation, not tenant data — see callTool).
    if (await indexExists(this.appEnv, INDEX_KEYS.docs)) {
      this.tool(
        "acumatica_search_docs",
        "Search the official Acumatica documentation (user guides, form/screen reference, release notes) for this instance's release. Use this for 'how do I...' / 'what does this screen or field do' / 'what changed in this release' questions — it answers from the vendor's official docs with no tenant data access. IMPORTANT: search matches SECTION HEADINGS and Form IDs, not body text — query with feature/section terminology (e.g. 'expense reclassification', 'release AP retainage'), not full sentences. For questions about a specific screen, pass its Form ID (e.g. formId='AP301000') — or just call acumatica_get_doc_section with the Form ID directly. Follow up with acumatica_get_doc_section to read a result's text.",
        {
          query: z
            .string()
            .optional()
            .describe("Feature/section keywords as the documentation would title them (e.g. 'dunning letters', 'physical inventory count'). Not full questions — headings are matched, not body text."),
          formId: z
            .string()
            .optional()
            .describe("A screen's Form ID (two letters + six characters, usually digits, e.g. 'AP301000', 'PMGI3055') to find that screen's reference sections."),
          guide: z
            .string()
            .optional()
            .describe("Optional guide filter by name (e.g. 'projects', 'form-reference', 'release-notes'). Omit to search all guides."),
          topN: z
            .coerce.number()
            .int()
            .min(1)
            .max(100)
            .default(20)
            .describe("Maximum number of matching sections to return (default 20)."),
        },
        async ({ query, formId, guide, topN }) => {
          return this.callTool(
            () => handleSearchDocs(this.appEnv, { query, formId, guide, topN }),
            "acumatica_search_docs",
            { query, formId, guide, topN },
            true
          );
        }
      );

      this.tool(
        "acumatica_get_doc_section",
        "Read a section of the official Acumatica documentation. Pass either a chunkId from acumatica_search_docs (e.g. 'projects:214') to get that section's text plus prev/next neighbors for browsing, or a Form ID (e.g. 'AP301000') to get the screen's reference documentation (purpose, toolbar commands, tabs and fields) — large screens return the first sections plus a list of the remaining ones to fetch individually. Content is the vendor's official documentation for this instance's release; it contains no tenant data.",
        {
          ref: z
            .string()
            .describe("A chunkId ('{guide}:{number}') from acumatica_search_docs, or a Form ID like 'AP301000'."),
        },
        async ({ ref }) => {
          return this.callTool(
            () => handleGetDocSection(this.appEnv, { ref }),
            "acumatica_get_doc_section",
            { ref },
            true
          );
        }
      );
    }

    // Stateless GI XML explainer — no index, no tenant call, always available.
    this.tool(
      "acumatica_explain_gi_xml",
      "Summarize the structure of a Generic Inquiry definition XML (as exported from the GI editor, SM208000): tables joined, relations, parameters, filters, grouping/sorting, and output columns. Paste the GI XML to understand an existing inquiry's design. This is a reading aid that parses the pasted XML — it does not query Acumatica or validate the GI.",
      {
        xml: z
          .string()
          .describe("The Generic Inquiry definition XML to summarize (paste the full export)."),
      },
      async ({ xml }) => {
        return this.callTool(
          () => handleExplainGiXml({ xml }),
          "acumatica_explain_gi_xml",
          { xmlLength: xml?.length ?? 0 }
        );
      }
    );

    await this.applyToolPolicy();
  }

  /**
   * Annotate every registered tool, and disable the writer tools while the
   * writes kill switch is off and the GI tools unless they are turned on.
   * A disabled tool is not listed and can't be called.
   *
   * - readOnlyHint is what Microsoft 365 Copilot federated connectors require
   *   before they will enable a tool; Claude treats it as a hint only.
   * - Writer tools are hidden (disabled) while writes are off. runWriter still
   *   enforces the kill switch on every call regardless.
   */
  private async applyToolPolicy(): Promise<void> {
    const writerNames = new Set(WRITER_TOOLS.map((s) => s.name));
    for (const [name, registered] of this.registeredTools) {
      const annotations = annotationsFor(name, writerNames);
      registered.update({ title: annotations.title, annotations });
    }
    const enabled = writesEnabled(
      await getConfig(this.appEnv.store, "writes_enabled", this.appEnv.ACUMATICA_WRITES_ENABLED)
    );
    if (!enabled) {
      for (const name of writerNames) this.registeredTools.get(name)?.disable();
    }
    if (!giToolsEnabled(this.appEnv.ACUMATICA_GI_TOOLS)) {
      for (const name of GI_TOOL_NAMES) this.registeredTools.get(name)?.disable();
    }
  }

  /**
   * Wraps a tool handler, catching known errors and returning
   * MCP-formatted text content.
   */
  private callTool(...args: Parameters<AcumaticaMcpServer["runTool"]>) {
    return track(this.runTool(...args));
  }

  private async runTool(
    fn: () => Promise<unknown>,
    toolName?: string,
    params?: Record<string, unknown>,
    // The docs tools set this: their payload is vendor documentation, not
    // business data, and the payroll/1099/AP guides legitimately discuss
    // fields NAMED "SSN" etc. — pattern redaction would mangle the prose.
    // Never set it on a tool that can return tenant records.
    skipRedaction = false
  ): Promise<{ content: Array<{ type: "text"; text: string }> }> {
    const start = Date.now();
    // Scrub any SSN/card-shaped needles the model passed inside filter
    // expressions or other string params. These go into the long-term
    // audit log; the name-based redactor doesn't help here because the
    // param *keys* (filterExpression, topN, etc.) are not PII.
    const toolParams = redactParamsForLog(params || {});

    try {
      const result = await fn();

      // Apply sensitive field redaction (stored setting, else environment variable)
      const { data, redactedFields: redacted } = skipRedaction
        ? { data: result, redactedFields: [] as string[] }
        : redactFields(result, this.redactPatterns, this.redactSkip);

      if (redacted.length > 0) {
        logRedaction(
          toolName || "unknown",
          this.props.acumaticaUsername,
          redacted
        );
      }

      // Log successful tool invocation. Per-HTTP-call logs are emitted
      // separately by AcumaticaClient as `acumatica_http_call`; this is
      // the MCP-level outcome as seen by the model.
      const durationMs = Date.now() - start;
      const invocationEntry = {
        level: "info",
        type: "tool_invocation",
        timestamp: new Date().toISOString(),
        tool: toolName || "unknown",
        acumaticaUsername: this.props.acumaticaUsername,
        params: toolParams,
        status: "success",
        durationMs,
      };
      logRecord(invocationEntry);

      const content: Array<{ type: "text"; text: string }> = [
        { type: "text" as const, text: JSON.stringify(data, null, 2) },
      ];

      if (redacted.length > 0) {
        content.push({
          type: "text" as const,
          text: `[Note: ${redacted.length} sensitive field(s) were automatically redacted. Verify critical data directly in Acumatica.]`,
        });
      }

      return { content };
    } catch (error) {
      const message =
        error instanceof AcumaticaApiError
          ? error.message
          : error instanceof RateLimitError
            ? error.message
            : error instanceof Error
              ? error.message
              : "An unexpected error occurred.";

      // Log failed tool invocation
      const durationMs = Date.now() - start;
      const errorEntry = {
        level: "error",
        type: "tool_invocation",
        timestamp: new Date().toISOString(),
        tool: toolName || "unknown",
        acumaticaUsername: this.props.acumaticaUsername,
        params: toolParams,
        status: "error",
        durationMs,
        error: message,
      };
      logError(toolName || "unknown", error);
      logRecord(errorEntry);

      // Rate-limit rejections get their own durable entry so the admin console
      // can answer "are the limits too tight?" — without this they're
      // indistinguishable from Acumatica failures in the tool_error stream,
      // and there'd be no data to tune the (now configurable) caps against.
      if (error instanceof RateLimitError) {
        logRateLimit({
          timestamp: new Date().toISOString(),
          tool: toolName || "unknown",
          acumaticaUsername: this.props.acumaticaUsername,
          limit: error.limit,
          limitValue: error.limitValue,
          retryAfterSeconds: error.retryAfterSeconds,
          waitedMs: error.waitedMs,
        });
      }

      // Hard auth failure: revoke the MCP grant so the next request 401s and
      // the client re-runs OAuth automatically instead of the user manually
      // disconnecting/reconnecting. This turn still returns the error text;
      // Claude typically retries, at which point the re-auth kicks in.
      if (error instanceof ReauthRequiredError) {
        try {
          await this.revokeUserGrants(this.props.acumaticaUsername);
        } catch (err) {
          // Best effort: without it the user reconnects by hand.
          console.error("Failed to revoke MCP grant for re-auth:", err instanceof Error ? err.message : err);
        }
      }

      // A rate-limit rejection is a server-side guardrail, not a failed query.
      // Return a structured envelope (retryAfterSeconds + explicit "don't
      // reword, don't switch tools, don't loop" guidance) rather than a bare
      // error string, which the model tends to answer by retrying instantly or
      // by trying a different tool. Same pattern as the truncation envelope.
      if (error instanceof RateLimitError) {
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(rateLimitEnvelope(error), null, 2) },
          ],
        };
      }

      return {
        content: [{ type: "text" as const, text: `Error: ${message}` }],
      };
    }
  }
}

function payloadFieldNames(payload: string | undefined): string {
  try {
    return Object.keys(JSON.parse(payload ?? "") as object).slice(0, 50).join(",");
  } catch {
    return "(not valid JSON)";
  }
}
