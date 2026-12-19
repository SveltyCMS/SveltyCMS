/**
 * @file src/plugins/smart-importer/mapping-tree.ts
 * @description Converts between wizard field-mapping rows and TransformationTree nodes.
 */

export type MappingNodeAction =
  | "map"
  | "split"
  | "merge"
  | "transform"
  | "enrich"
  | "relink"
  | "filter"
  | "ignore";

export type MappingNodeType =
  | "content_type"
  | "field"
  | "taxonomy"
  | "view"
  | "rule"
  | "ecom_variant";

export interface MappingNode {
  id: string;
  label: string;
  type: MappingNodeType;
  suggestedTarget: string;
  confidence: number;
  action: MappingNodeAction;
  children?: MappingNode[];
  aiSuggestion?: {
    level: "critical" | "warning" | "info" | "success";
    message: string;
  };
  sampleValue?: string;
  selected?: boolean;
  open?: boolean;
}

export interface WizardFieldMapping {
  source: string;
  target: string;
  confidence: number;
  type: string;
  action?: string;
}
