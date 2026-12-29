// Type-only dependencies of shared CE code. Keep these declarations local to
// the CE check. The modules themselves are absent from the CE distribution.
declare module '*/modules/algolia-search/frontend/js/types' {
  export interface AlgoliaConfig {
    appId: string
    apiKey: string
    indexes: { wiki?: string }
  }
}

declare module '*/modules/symbol-palette/frontend/js/data/symbols' {
  export interface SymbolWithCharacter {
    command: string
  }
}

declare module '*/modules/notifications/app/src/types.js' {
  export type NotificationPreferencesSchema = {
    commentOnOwnProject: boolean
    commentOnInvitedProject: boolean
    repliesOnAuthoredThread: boolean
    repliesOnParticipatingThread: boolean
    mentionsInThread: boolean
    commentResolvedOnAuthoredThread: boolean
    commentResolvedOnParticipatingThread: boolean
    commentReopenedOnAuthoredThread: boolean
    commentReopenedOnParticipatingThread: boolean
    trackedChangesOnOwnProject: boolean
    trackedChangesOnInvitedProject: boolean
    trackChangesAcceptedOnAuthoredChange: boolean
    trackChangesRejectedOnAuthoredChange: boolean
  }
  export type GlobalNotificationPreferencesSchema = NotificationPreferencesSchema & {
    muteAllNotifications: boolean
  }
}

// Opaque metadata for optional features without consumers in CE.
declare module '*/modules/group-settings/frontend/js/utils/types' {
  export type GroupSSOTestResult = unknown
}
declare module '*/modules/sharing-permissions/app/src/types' {
  export type SharingPermissions = unknown
}
declare module '*/modules/admin-panel/frontend/js/features/script-logs/script-log' {
  export type ScriptLogType = unknown
}
declare module '@wf/domain/writefull-public-env' {
  export type WritefullPublicEnv = unknown
}
