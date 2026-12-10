#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int journal;
static bool evidence_failed;
static sigset_t signals;
static const char *trial_id;

static bool valid_trial_id(const char *value)
{
    if (strlen(value) != 36)
        return false;
    for (size_t i = 0; i < 36; i++) {
        char c = value[i];
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (c != '-')
                return false;
        } else if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
            return false;
        }
    }
    return true;
}

static long long monotonic_ms(void)
{
    struct timespec value;
    if (clock_gettime(CLOCK_MONOTONIC, &value) < 0)
        _exit(125);
    return value.tv_sec * 1000LL + value.tv_nsec / 1000000;
}

static void record(const char *event, pid_t pid, int value)
{
    long long at = monotonic_ms();
    int written = trial_id
        ? dprintf(journal, "{\"event\":\"%s\",\"atMs\":%lld,\"pid\":%ld,\"value\":%d,"
                  "\"trialId\":\"%s\",\"guardPid\":%ld}\n", event, at, (long)pid, value,
                  trial_id, (long)getpid())
        : dprintf(journal, "{\"event\":\"%s\",\"atMs\":%lld,\"pid\":%ld,\"value\":%d}\n",
                  event, at, (long)pid, value);
    if (written < 0 || fdatasync(journal) < 0) {
        perror("guard journal");
        evidence_failed = true;
        // Keep supervising if the evidence disk stops accepting writes.
    }
}

static int reap_value(int status)
{
    return WIFEXITED(status) ? WEXITSTATUS(status) : -WTERMSIG(status);
}

static void stop_child(pid_t pid, int signal_number)
{
    // Only unreaped direct children are signalled. They retain their PID until waitpid.
    if (kill(pid, signal_number) < 0 && errno != ESRCH)
        record("signal.error", pid, errno);
}

static void signal_adopted(void)
{
    DIR *proc = opendir("/proc");
    if (!proc) {
        record("children.error", getpid(), errno);
        return;
    }
    struct dirent *entry;
    while ((entry = readdir(proc))) {
        char *end;
        long value = strtol(entry->d_name, &end, 10);
        if (value <= 0 || value > INT_MAX || *end != '\0')
            continue;
        pid_t pid = (pid_t)value;
        siginfo_t status = {0};
        // Kernel validates child ownership; this single-threaded reaper never
        // releases the PID between the non-consuming wait and the signal.
        if (waitid(P_PID, (id_t)pid, &status, WEXITED | WNOHANG | WNOWAIT) == 0)
            stop_child(pid, SIGKILL);
    }
    closedir(proc);
}

static int supervise(pid_t observer, long duration)
{
    long long deadline = monotonic_ms() + duration;
    bool stopping = false;
    bool forced = false;
    bool observer_exited = false;
    int result = 125;
    for (;;) {
        int status;
        pid_t pid;
        while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
            int value = reap_value(status);
            if (pid == observer) {
                result = value;
                observer_exited = true;
                deadline = monotonic_ms() + 3000;
                record("observer.exit", pid, value);
            } else {
                record("adopted.exit", pid, value);
            }
        }
        if (pid < 0 && errno == ECHILD) {
            record("scope.empty", getpid(), 0);
            if (evidence_failed || !observer_exited)
                return 125;
            return result < 0 ? 128 - result : result;
        }
        if (pid < 0 && errno != EINTR) {
            record("wait.error", getpid(), errno);
            return 125;
        }

        long long now = monotonic_ms();
        if (observer_exited) {
            if (now >= deadline) {
                record("cleanup.timeout", getpid(), 1);
                return 125;
            }
            signal_adopted();
        } else if (now >= deadline) {
            if (!stopping) {
                record("guard.deadline", observer, 0);
                stop_child(observer, SIGINT);
                stopping = true;
                deadline = now + 1000;
            } else if (!forced) {
                record("observer.force", observer, 0);
                stop_child(observer, SIGKILL);
                forced = true;
                deadline = now + 3000;
            } else {
                record("observer.timeout", observer, 1);
                return 125;
            }
        }
        struct timespec poll = {.tv_nsec = 20000000};
        int received = sigtimedwait(&signals, NULL, &poll);
        if (received == SIGTERM && !stopping && !observer_exited) {
            record("external.cancel", observer, 0);
            stop_child(observer, SIGTERM);
            stopping = true;
            deadline = monotonic_ms() + 1000;
        } else if (received == SIGUSR1 && !stopping && !observer_exited) {
            record("observer.force_fixture", observer, 0);
            stop_child(observer, SIGKILL);
            stopping = true;
            forced = true;
            deadline = monotonic_ms() + 3000;
        }
    }
}

int main(int argc, char **argv)
{
    trial_id = getenv("T4A_TRIAL_ID");
    if (trial_id && !valid_trial_id(trial_id)) {
        fprintf(stderr, "invalid guard trial ID\n");
        return 2;
    }
    char *end;
    long duration = argc > 3 ? strtol(argv[2], &end, 10) : 0;
    if (argc < 4 || duration < 20 || duration > 120000 || *end != '\0') {
        fprintf(stderr, "usage: guard NEW_DIRECTORY TIMEOUT_MS NODE TRIAL_SCRIPT ARGS...\n");
        return 2;
    }
    if (mkdir(argv[1], 0700) < 0) {
        perror("guard output directory");
        return 2;
    }
    int output = open(argv[1], O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    int parent_dir = openat(output, "..", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    journal = openat(output, "guard.jsonl", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (journal < 0 || fsync(output) < 0 || fsync(parent_dir) < 0 ||
        prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) < 0) {
        perror("guard setup");
        return 125;
    }
    close(output);
    close(parent_dir);

    sigemptyset(&signals);
    sigaddset(&signals, SIGTERM);
    sigaddset(&signals, SIGUSR1);
    sigaddset(&signals, SIGCHLD);
    const struct sigaction normal_child_status = {.sa_handler = SIG_DFL};
    if (sigaction(SIGCHLD, &normal_child_status, NULL) < 0 ||
        sigprocmask(SIG_BLOCK, &signals, NULL) < 0)
        return 125;
    pid_t observer = fork();
    if (observer == 0) {
        char guard_pid[32];
        snprintf(guard_pid, sizeof guard_pid, "%ld", (long)getppid());
        unsetenv("T4A_GUARD_PID");
        if (setenv("T4A_GUARD_PID", guard_pid, 1) < 0 ||
            sigprocmask(SIG_UNBLOCK, &signals, NULL) < 0)
            _exit(125);
        execvp(argv[3], argv + 3);
        perror("guard observer");
        _exit(126);
    }
    if (observer < 0) {
        record("fork.error", getpid(), errno);
        return 125;
    }
    record("observer.begin", observer, 0);
    int result = supervise(observer, duration);
    close(journal);
    return result;
}
