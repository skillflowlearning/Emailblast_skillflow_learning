import { NextRequest, NextResponse } from 'next/server';
import { requireOwner } from '@/lib/server/auth';
import { workspaceStore } from '@/lib/server/store';
import { failure } from '@/lib/server/responses';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    const owner = await requireOwner(request);
    const ws = await workspaceStore().read(owner);

    const campaigns = Object.values(ws.campaigns)
      .map(({ state }) => {
        const recipients = state.recipients;
        const sent = recipients.filter((r) => r.status === 'sent' || r.status === 'bounced' || Boolean(r.sentAt)).length;
        const bounced = recipients.filter((r) => r.status === 'bounced').length;
        const delivered = recipients.filter((r) => r.status === 'sent').length;
        const opened = recipients.filter((r) => Boolean(r.openedAt)).length;
        const clicked = recipients.filter((r) => Boolean(r.clickedAt)).length;
        const unsubscribed = recipients.filter(
          (r) =>
            Boolean(r.unsubscribedAt) ||
            (r.status === 'skipped' && /unsubscribed|stop/i.test(r.skipReason || '')) ||
            /unsubscribed|stop/i.test(ws.suppression[r.email.toLowerCase()]?.reason || ''),
        ).length;
        const skipped = recipients.filter((r) => r.status === 'skipped').length;
        const suppressedOrUnsubscribed = recipients.filter((r) => r.status === 'skipped' || Boolean(r.unsubscribedAt)).length;
        const pending = recipients.filter((r) => r.status === 'pending' || r.status === 'sending').length;

        return {
          id: state.campaign.id,
          name: state.campaign.name,
          subject: state.campaign.subject,
          status: state.campaign.status,
          providerMode: state.campaign.providerMode || (state.simulationMode ? 'simulation' : 'live'),
          createdAt: state.campaign.createdAt,
          completedAt: state.campaign.completedAt,
          totalRecipients: recipients.length,
          sent,
          delivered,
          bounced,
          opened,
          clicked,
          unsubscribed,
          suppressedOrUnsubscribed,
          skipped,
          pending,
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt);

    const summary = campaigns.reduce(
      (acc, c) => ({
        sent: acc.sent + c.sent,
        delivered: acc.delivered + c.delivered,
        bounced: acc.bounced + c.bounced,
        opened: acc.opened + c.opened,
        clicked: acc.clicked + c.clicked,
        unsubscribed: acc.unsubscribed + c.unsubscribed,
        skipped: acc.skipped + c.skipped,
        pending: acc.pending + c.pending,
      }),
      { sent: 0, delivered: 0, bounced: 0, opened: 0, clicked: 0, unsubscribed: 0, skipped: 0, pending: 0 },
    );

    const mailboxes = ws.mailboxes.map((m) => ({
      id: m.id,
      email: m.email,
      status: m.status,
      dailyCap: m.dailyCap,
      sentToday: m.sentToday,
      totalSent: m.totalSent,
      bouncesCount: m.bouncesCount,
      bounceRate: m.bounceRate,
      complaintsCount: m.complaintsCount || 0,
      recentSeedPlacements: m.recentSeedPlacements,
      health: m.health,
      pauseReason: m.pauseReason,
      pausedAt: m.pausedAt,
      cooldownUntil: m.cooldownUntil,
      pauseHistory: m.pauseHistory || [],
    }));

    return NextResponse.json({
      summary,
      campaigns,
      mailboxes,
      suppressionCount: Object.keys(ws.suppression).length,
    });
  } catch (error) {
    return failure(error);
  }
}
