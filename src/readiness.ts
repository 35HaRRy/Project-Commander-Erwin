import type { SimulatedTaskInput } from './contracts';

export interface PlanningStandards {
  requireAcceptanceCriteria: boolean;
  requireAffectedPaths: boolean;
  requiredSpecificationSections: string[];
  plannerInstructions: string[];
}

export interface PlanningStandardOverrides {
  requireAcceptanceCriteria?: boolean;
  requireAffectedPaths?: boolean;
  additionalSpecificationSections?: string[];
  additionalPlannerInstructions?: string[];
}

export interface ReadinessMissingItem {
  field: 'title' | 'description' | 'acceptanceCriteria' | 'affectedPaths';
  question: string;
}

export interface ReadinessAssessment {
  status: 'complete' | 'missing-information';
  missing: ReadinessMissingItem[];
  standards: PlanningStandards;
  summary: string;
}

const globalStandards: PlanningStandards = {
  requireAcceptanceCriteria: true,
  requireAffectedPaths: false,
  requiredSpecificationSections: ['Goal', 'Scope', 'Verification'],
  plannerInstructions: [
    'Keep project code read-only.',
    'Write only the specification, acceptance criteria, subtasks and intended file list.',
  ],
};

function cleanLines(values: readonly string[] | undefined, field: string): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.length > 20
    || values.some((value) => typeof value !== 'string' || !value.trim() || value.length > 300)) {
    throw new Error(`${field} must contain at most 20 nonempty strings of at most 300 characters.`);
  }
  return [...new Set(values.map((value) => value.trim()))];
}

export function resolvePlanningStandards(overrides: PlanningStandardOverrides = {}): PlanningStandards {
  const sections = [
    ...globalStandards.requiredSpecificationSections,
    ...cleanLines(overrides.additionalSpecificationSections, 'additionalSpecificationSections'),
  ];
  const instructions = [
    ...globalStandards.plannerInstructions,
    ...cleanLines(overrides.additionalPlannerInstructions, 'additionalPlannerInstructions'),
  ];
  return {
    requireAcceptanceCriteria: overrides.requireAcceptanceCriteria ?? globalStandards.requireAcceptanceCriteria,
    requireAffectedPaths: overrides.requireAffectedPaths ?? globalStandards.requireAffectedPaths,
    requiredSpecificationSections: [...new Set(sections)],
    plannerInstructions: [...new Set(instructions)],
  };
}

function completeSyntheticTask(): SimulatedTaskInput {
  return {
    title: 'Simulated end-to-end Task',
    description: 'A complete synthetic Task fixture used to exercise the local Lead without external services.',
    acceptanceCriteria: ['The simulated Run records each lifecycle step exactly once.'],
  };
}

export function assessTaskReadiness(
  task: SimulatedTaskInput | undefined,
  standards: PlanningStandards,
): ReadinessAssessment {
  const effective = task ?? completeSyntheticTask();
  const missing: ReadinessMissingItem[] = [];
  if (!effective.title?.trim()) {
    missing.push({ field: 'title', question: "What is the Task's concise outcome?" });
  }
  if (!effective.description?.trim()) {
    missing.push({ field: 'description', question: 'What context, scope and constraints should the Planner use?' });
  }
  if (standards.requireAcceptanceCriteria && !effective.acceptanceCriteria?.some((item) => item.trim())) {
    missing.push({ field: 'acceptanceCriteria', question: 'What acceptance criteria prove the Task is done?' });
  }
  if (standards.requireAffectedPaths && !effective.affectedPaths?.some((item) => item.trim())) {
    missing.push({ field: 'affectedPaths', question: 'Which files or modules are expected to change?' });
  }
  const status = missing.length === 0 ? 'complete' : 'missing-information';
  return {
    status,
    missing,
    standards,
    summary: status === 'complete'
      ? 'Definition of Ready check complete; the Task proceeds directly to planning.'
      : `Definition of Ready check found ${missing.length} missing item(s): ${missing.map(({ field }) => field).join(', ')}.`,
  };
}
