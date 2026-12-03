/**
 * Server-side mirror of the frontend's notificationHref() map
 * (frontend/src/utils/notifications.js) — push payload URLs must point at REAL
 * app routes. Keep the two in sync; the stored notifications.url is what the
 * notification center will prefer once the frontend stage lands.
 */
const BY_TYPE = {
  new_notice: '/notices',
  new_vision: '/visions',
  new_help: '/help',
  new_poll: '/polls',
  registration_pending: '/admin/approvals',
  registration_approved: '/profile',
  registration_rejected: '/profile',
  payment_pending: '/admin/payments',
  payment_approved: '/payments',
  payment_rejected: '/payments',
  job_pending: '/admin/moderation',
  job_approved: '/jobs',
  job_rejected: '/jobs',
  vision_pending: '/visions',
  vision_approved: '/visions',
  vision_rejected: '/visions',
  vision_implemented: '/visions',
  help_status: '/help',
  gallery_pending: '/gallery',
  gallery_approved: '/gallery',
  gallery_rejected: '/gallery',
  contribution_setup: '/profile#contribution',
  contribution_updated: '/profile#contribution',
  admin_broadcast: '/notifications',
  // Legacy types still present on historical rows.
  approval: '/profile',
  job: '/jobs',
  application: '/my-applications',
  event: '/my-registrations',
  notice: '/notices',
  promotion: '/profile',
  demotion: '/profile',
};

/** In-app destination for a notification, or '/notifications' as a safe fallback. */
export function buildNotificationUrl({ type, entityType = null, entityId = null } = {}) {
  if (type === 'new_job' || type === 'new_event') {
    const id = entityId != null ? Number(entityId) : null;
    const base = type === 'new_job' ? '/jobs' : '/events';
    return id ? `${base}/${id}` : base;
  }
  if (BY_TYPE[type]) return BY_TYPE[type];
  const id = entityId != null ? Number(entityId) : null;
  if (entityType === 'job' && id) return `/jobs/${id}`;
  if (entityType === 'event' && id) return `/events/${id}`;
  return '/notifications';
}
