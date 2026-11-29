package ru.babytracker.timernotification;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;

final class FamilySyncScheduler {
    static final int JOB_ID = 0x4c554c;
    static final long PERIOD_MILLIS = 30L * 60L * 1000L;

    private FamilySyncScheduler() {}

    static void schedule(Context context, boolean enabled) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (!enabled) {
            scheduler.cancel(JOB_ID);
            FamilySyncJobService.stopRunning();
            return;
        }
        if (scheduler.getPendingJob(JOB_ID) != null) return;
        JobInfo.Builder job = new JobInfo.Builder(JOB_ID, new ComponentName(context, FamilySyncJobService.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPersisted(true)
            .setPeriodic(PERIOD_MILLIS);
        if (scheduler.schedule(job.build()) != JobScheduler.RESULT_SUCCESS) {
            throw new IllegalStateException("Family sync job could not be scheduled");
        }
    }
}
