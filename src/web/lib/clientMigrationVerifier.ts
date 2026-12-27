export {
  analyzeMigrationFiles,
  analyzeMigrationSource,
  type EnrichedMigrationReport,
  type FileAnalysisInput,
  MIGRATION_PRESETS,
  type MigrationOperatorPreset,
  stripCommentsFromLines,
} from "../../shared/migration/analyzer.ts";
export {
  buildSarifReport,
  type EnrichedMigrationFinding,
  type FindingFilterCriteria,
  filterMigrationFindings,
  formatMigrationJsonReport,
  formatRichMigrationMarkdown,
  matchesEntryCriteria,
  type PerFileMigrationSummary,
} from "../../shared/migration/formatters.ts";
