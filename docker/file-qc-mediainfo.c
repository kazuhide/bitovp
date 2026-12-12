#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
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
#include <sys/resource.h>
#include <sys/socket.h>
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

/* Keep these bounds in sync with the Worker-side protocol. */
#define INPUT_CHUNK_BYTES (64U * 1024U)
#define RANGE_MAX_REQUESTS 512U
#define RANGE_MAX_BYTES (32U * 1024U * 1024U)
#define RANGE_MAX_JSON (4U * 1024U * 1024U)
#define RANGE_MAX_SIZE UINT64_C(9007199254740991)
#define RANGE_DEADLINE_SECONDS 60U
#define MEDIAINFO_ADDRESS_SPACE_BYTES (384U * 1024U * 1024U)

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

static int limit_address_space(void)
{
    struct rlimit limit;
    if (getrlimit(RLIMIT_AS, &limit) != 0)
        return -1;
    if (limit.rlim_cur > MEDIAINFO_ADDRESS_SPACE_BYTES)
        limit.rlim_cur = MEDIAINFO_ADDRESS_SPACE_BYTES;
    if (limit.rlim_max > MEDIAINFO_ADDRESS_SPACE_BYTES)
        limit.rlim_max = MEDIAINFO_ADDRESS_SPACE_BYTES;
    return setrlimit(RLIMIT_AS, &limit);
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

static int range_size(const char *text, uint64_t *size)
{
    if (*text < '1' || *text > '9')
        return -1;
    uint64_t value = 0;
    for (; *text; ++text) {
        if (*text < '0' || *text > '9')
            return -1;
        unsigned int digit = (unsigned int)(*text - '0');
        if (value > (RANGE_MAX_SIZE - digit) / 10U)
            return -1;
        value = value * 10U + digit;
    }
    *size = value;
    return 0;
}

static int is_local_stream(int fd)
{
    struct stat info;
    if (fstat(fd, &info) != 0)
        return 0;
    if (S_ISFIFO(info.st_mode))
        return 1;
    /* Node uses a Unix stream socket pair for child stdio. */
    struct sockaddr_storage address;
    socklen_t length = sizeof(address);
    int type = 0;
    socklen_t type_length = sizeof(type);
    return S_ISSOCK(info.st_mode) &&
           getsockname(fd, (struct sockaddr *)&address, &length) == 0 &&
           address.ss_family == AF_UNIX &&
           getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &type_length) == 0 &&
           type == SOCK_STREAM;
}

static ssize_t read_range(unsigned char *buffer, size_t amount, uint64_t offset)
{
    if (printf("R %" PRIu64 " %zu\n", offset, amount) < 0 || fflush(stdout) != 0)
        return -1;
    /* No reply can enlarge the buffer requested by the parser. */
    char expected[32];
    int length = snprintf(expected, sizeof(expected), "D %zu\n", amount);
    if (length <= 0 || (size_t)length >= sizeof(expected))
        return -1;
    for (int i = 0; i < length; ++i) {
        if (getchar() != (unsigned char)expected[i])
            return -1;
    }
    return fread(buffer, 1, amount, stdin) == amount ? (ssize_t)amount : -1;
}

static int write_range_json(const char *json)
{
    size_t length = strnlen(json, RANGE_MAX_JSON + 1U);
    return length <= RANGE_MAX_JSON &&
           printf("J %zu\n", length) >= 0 &&
           fwrite(json, 1, length, stdout) == length &&
           fflush(stdout) == 0;
}

static int read_media(const struct media_buffer_api *api, void *handle, int input, uint64_t size)
{
    unsigned char buffer[INPUT_CHUNK_BYTES];
    const int range_mode = input < 0;
    unsigned int requests = 0;
    size_t transferred = 0;
    int recognized = 0;
    uint64_t offset = 0;
    if (!api->init(handle, size, offset))
        return -1;

    while (offset < size) {
        size_t amount = size - offset < sizeof(buffer) ? (size_t)(size - offset) : sizeof(buffer);
        ssize_t count;
        if (range_mode) {
            if (++requests > RANGE_MAX_REQUESTS || amount > RANGE_MAX_BYTES - transferred)
                return -1;
            count = read_range(buffer, amount, offset);
            transferred += amount;
        } else {
            count = pread(input, buffer, amount, (off_t)offset);
            if (count < 0 && errno == EINTR)
                continue;
        }
        if (count <= 0)
            return -1;

        size_t status = api->consume(handle, buffer, (size_t)count);
        if (status & 1U) /* Open_Buffer_Continue: container recognized. */
            recognized = 1;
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

    return api->finalize(handle) && (!range_mode || recognized) ? 0 : -1;
}

int main(int argc, char **argv)
{
    int version_only = argc == 2 && strcmp(argv[1], "--Version") == 0;
    int range_mode = argc == 5 && strcmp(argv[3], "--RangeBytes") == 0;
    uint64_t size = 0;
    if (!version_only &&
        ((argc != 4 && !range_mode) || strcmp(argv[1], "--Output=JSON") != 0 ||
         strcmp(argv[2], "--Full") != 0 || (!range_mode && argv[3][0] != '/')))
        return failed("expected --Version or --Output=JSON --Full followed by an absolute path or --RangeBytes SIZE");
    if (range_mode) {
        if (range_size(argv[4], &size) != 0 ||
            !is_local_stream(STDIN_FILENO) || !is_local_stream(STDOUT_FILENO))
            return failed("range mode requires a positive safe size and local stdin/stdout pipes");
        alarm(RANGE_DEADLINE_SECONDS);
    }

    if (limit_address_space() != 0)
        return failed("could not limit the MediaInfo process address space");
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

    int input = -1;
    if (!range_mode) {
        input = open(argv[3], O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
        struct stat info;
        if (input < 0 || fstat(input, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size <= 0)
            return failed("the input must be a nonempty regular staged file");
        size = (uint64_t)info.st_size;
    }

    /* Only the pre-opened file or inherited local input pipe can supply media. */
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
    if (read_media(&api, handle, input, size) != 0)
        return failed(range_mode ? "the range input could not be parsed" : "the staged file could not be parsed");
    if (!range_mode)
        close(input);
    const char *json = inform(handle, 0);
    if (!json || json[0] != '{' ||
        (range_mode ? !write_range_json(json) : puts(json) == EOF || fflush(stdout) != 0))
        return failed("MediaInfo did not return JSON");
    delete_handle(handle);
    dlclose(library);
    return EXIT_SUCCESS;
}
