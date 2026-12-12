#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef BITOVP_MEDIAINFO_VERSION
#define BITOVP_MEDIAINFO_VERSION "23.04"
#endif

#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif

#if defined(__x86_64__)
#define PROBE_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define PROBE_ARCH AUDIT_ARCH_AARCH64
#else
#error "File QC MediaInfo confinement requires x86-64 or arm64 Linux"
#endif

static int failed(const char *message)
{
    fprintf(stderr, "File QC MediaInfo: %s\n", message);
    return EXIT_FAILURE;
}

static int confine_files(void)
{
    /* ABI 3 includes rename and truncate restrictions. Require it. */
    if (syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) < 3)
        return -1;
    struct landlock_ruleset_attr policy = {
        .handled_access_fs = LANDLOCK_ACCESS_FS_EXECUTE |
            LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_READ_FILE |
            LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_REMOVE_DIR |
            LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR |
            LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
            LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |
            LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM |
            LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_TRUNCATE,
    };
    int rules = (int)syscall(SYS_landlock_create_ruleset, &policy, sizeof(policy), 0);
    if (rules < 0)
        return -1;
    int result = (int)syscall(SYS_landlock_restrict_self, rules, 0);
    close(rules);
    return result;
}

#define DENY_SYSCALL(number) \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (number), 0, 1), \
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)

static int confine_network(void)
{
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PROBE_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if defined(__x86_64__)
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
#endif
        DENY_SYSCALL(SYS_socket),
        DENY_SYSCALL(SYS_socketpair),
        DENY_SYSCALL(SYS_connect),
        DENY_SYSCALL(SYS_io_uring_setup),
        DENY_SYSCALL(SYS_io_uring_enter),
        DENY_SYSCALL(SYS_io_uring_register),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog policy = {
        .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
        .filter = filter,
    };
    return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &policy, 0L, 0L);
}

struct media_buffer_api {
    size_t (*init)(void *, uint64_t, uint64_t);
    size_t (*consume)(void *, unsigned char *, size_t);
    uint64_t (*seek)(void *);
    size_t (*finalize)(void *);
};

static int read_media(const struct media_buffer_api *api, void *handle, int input, uint64_t size)
{
    unsigned char buffer[64 * 1024];
    uint64_t offset = 0;
    if (!api->init(handle, size, offset))
        return -1;

    while (offset < size) {
        size_t amount = size - offset < sizeof(buffer) ? (size_t)(size - offset) : sizeof(buffer);
        ssize_t count = pread(input, buffer, amount, (off_t)offset);
        if (count < 0 && errno == EINTR)
            continue;
        if (count <= 0)
            return -1;

        size_t status = api->consume(handle, buffer, (size_t)count);
        if (status & (1U << 3)) /* Open_Buffer_Continue: analysis finalized. */
            break;
        uint64_t requested = api->seek(handle);
        if (requested == UINT64_MAX) {
            offset += (uint64_t)count;
        } else {
            if (requested > size || !api->init(handle, size, requested))
                return -1;
            offset = requested;
        }
    }

    return api->finalize(handle) ? 0 : -1;
}

int main(int argc, char **argv)
{
    int version_only = argc == 2 && strcmp(argv[1], "--Version") == 0;
    if (!version_only &&
        (argc != 4 || strcmp(argv[1], "--Output=JSON") != 0 ||
         strcmp(argv[2], "--Full") != 0 || argv[3][0] != '/'))
        return failed("expected --Version or --Output=JSON --Full with an absolute input path");

    if (clearenv() != 0 || syscall(SYS_close_range, 3U, UINT_MAX, 0U) != 0)
        return failed("could not clear the process environment and inherited descriptors");
    /* Load the pinned runtime before removing filesystem access. */
    void *library = dlopen("libmediainfo.so.0", RTLD_NOW | RTLD_LOCAL);
    if (library == NULL)
        return failed("the MediaInfo library is unavailable");

    void *(*new_handle)(void) = dlsym(library, "MediaInfoA_New");
    void (*delete_handle)(void *) = dlsym(library, "MediaInfoA_Delete");
    const char *(*option)(void *, const char *, const char *) = dlsym(library, "MediaInfoA_Option");
    const char *(*inform)(void *, size_t) = dlsym(library, "MediaInfoA_Inform");
    struct media_buffer_api api = {
        .init = dlsym(library, "MediaInfoA_Open_Buffer_Init"),
        .consume = dlsym(library, "MediaInfoA_Open_Buffer_Continue"),
        .seek = dlsym(library, "MediaInfoA_Open_Buffer_Continue_GoTo_Get"),
        .finalize = dlsym(library, "MediaInfoA_Open_Buffer_Finalize"),
    };
    if (!new_handle || !delete_handle || !option || !inform ||
        !api.init || !api.consume || !api.seek || !api.finalize)
        return failed("the MediaInfo library does not expose the expected interface");
    const char *version = option(NULL, "Info_Version", "");
    if (!version || strcmp(version, "MediaInfoLib - v" BITOVP_MEDIAINFO_VERSION) != 0)
        return failed("the MediaInfo library version does not match the pinned version");
    if (version_only)
        return puts(version) == EOF ? EXIT_FAILURE : EXIT_SUCCESS;

    const char *path = argv[3];
    int input = open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
    struct stat info;
    if (input < 0 || fstat(input, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size <= 0)
        return failed("the input must be a nonempty regular staged file");

    /* Only the pre-opened file can provide media bytes under this policy. */
    if (prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L) != 0 ||
        confine_files() != 0 || confine_network() != 0)
        return failed("could not enforce the single-file process policy");

    option(NULL, "CharSet", "UTF-8");
    void *handle = new_handle();
    if (!handle)
        return failed("could not initialize MediaInfo");
    option(handle, "Inform", "JSON");
    option(handle, "Complete", "1");
    option(handle, "LineSeparator", "\n");
    option(handle, "File_TestContinuousFileNames", "0");
    option(handle, "File_TestDirectory", "0");
    option(handle, "File_CheckSideCarFiles", "0");
    if (read_media(&api, handle, input, (uint64_t)info.st_size) != 0)
        return failed("the staged file could not be parsed");
    close(input);
    const char *json = inform(handle, 0);
    if (!json || json[0] != '{' || puts(json) == EOF || fflush(stdout) != 0)
        return failed("MediaInfo did not return JSON");
    delete_handle(handle);
    dlclose(library);
    return EXIT_SUCCESS;
}
