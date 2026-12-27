import { isStale, type ProjectProfile } from './projectTypes';

export interface ProjectBriefing {
  project: string;
  source: 'recorded_project_status';
  statusUpdatedAt?: number;
  indexedAt: number;
  indexStale: boolean;
  goal?: string;
  progress?: string;
  completed: string[];
  blockers: string[];
  nextSteps: string[];
}

/** Summarize recorded information without inferring milestones or deadlines. */
export function buildProjectBriefing(profile: ProjectProfile, now = Date.now()): ProjectBriefing {
  const { dev } = profile;
  const blockers = [...(dev.blockers ?? [])];
  const indexStale = isStale(profile, now);
  const nextSteps = blockers.map((blocker) => `Review and resolve the recorded blocker: ${blocker}`);
  if (indexStale) nextSteps.push('Refresh the project index before relying on file metadata.');
  if (!dev.goal || !dev.updatedAt) {
    nextSteps.push('Confirm the current project goal and status.');
  } else if (blockers.length === 0) {
    nextSteps.push('Review the next milestone for the recorded goal.');
  }
  return {
    project: profile.name,
    source: 'recorded_project_status',
    statusUpdatedAt: dev.updatedAt,
    indexedAt: profile.lastIndexedAt,
    indexStale,
    goal: dev.goal,
    progress: dev.progress,
    completed: [...(dev.completed ?? [])],
    blockers,
    nextSteps,
  };
}

/** Short text for the existing task summary. The full briefing remains structured. */
export function summarizeProjectBriefing(brief: ProjectBriefing): string {
  const parts = [
    brief.project,
    brief.goal ? `Goal: ${brief.goal}` : 'Goal not recorded',
    brief.blockers.length ? `Blockers: ${brief.blockers.join(', ')}` : 'No blockers recorded',
    brief.indexStale ? 'Project index is stale' : '',
    brief.nextSteps.length ? `Next: ${brief.nextSteps[0]}` : '',
  ];
  return parts.filter(Boolean).join(' | ');
}
