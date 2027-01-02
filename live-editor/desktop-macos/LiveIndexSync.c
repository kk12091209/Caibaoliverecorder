// macOS 14+, stable Node-API. Only borrowed open files, never paths.
// libuv's Darwin fsync AND fdatasync both request F_FULLFSYNC first.
// For live staging only, order the original and its duplicate before the
// index transaction. The caller still issues periodic and final full syncs.
#define NAPI_VERSION 8
#include <node_api.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

typedef struct {
    napi_async_work work;
    napi_deferred result;
    int original, part, status;
    int64_t end;
} Request;

// 0 = ordered, 1 = ordinary full sync required, negative = real I/O failure.
static int order_writes(const Request *r) {
    struct stat tmp;
    struct statfs volume;
    if (fstat(r->part, &tmp) || fstatfs(r->part, &volume)) return -errno;
    if (!S_ISREG(tmp.st_mode) || tmp.st_nlink != 1 || tmp.st_size <= 0 ||
        !(volume.f_flags & MNT_LOCAL) || strcmp(volume.f_fstypename, "apfs") != 0)
        return 1;

    // Darwin fsync pushes the consumed primary bytes to the device.
    // F_BARRIERFSYNC includes fsync of the part. Neither step alone
    // promises that the device's volatile cache has drained on return.
    int rc;
    if (r->original >= 0) {
        struct stat raw;
        if (fstat(r->original, &raw)) return -errno;
        if (!S_ISREG(raw.st_mode) || raw.st_nlink != 1 || raw.st_dev != tmp.st_dev ||
            raw.st_ino == tmp.st_ino || raw.st_size < r->end || tmp.st_size > r->end)
            return 1;
        do { rc = fsync(r->original); } while (rc < 0 && errno == EINTR);
        if (rc < 0) return errno == ENOTSUP || errno == EINVAL ? 1 : -errno;
    }
    do { rc = fcntl(r->part, F_BARRIERFSYNC, 0); } while (rc < 0 && errno == EINTR);
    if (rc < 0) return errno == ENOTSUP || errno == EINVAL ? 1 : -errno;
    return 0;
}

static void release_files(Request *r) {
    if (r->original >= 0) close(r->original);
    if (r->part >= 0) close(r->part);
    r->original = r->part = -1;
}

static void execute(napi_env env, void *data) {
    (void)env;
    Request *r = data;
    r->status = order_writes(r);
    release_files(r);
}

static void complete(napi_env env, napi_status status, void *data) {
    Request *r = data;
    release_files(r); // Also runs if cancelled before dispatch.
    napi_value value;
    if (napi_create_int32(env, status == napi_ok ? r->status : -ECANCELED, &value) == napi_ok)
        napi_resolve_deferred(env, r->result, value);
    napi_delete_async_work(env, r->work);
    free(r);
}

static napi_value schedule(napi_env env, napi_callback_info info, int cache) {
    size_t argc = 3;
    napi_value args[3], promise, label;
    int32_t raw = -1, tmp;
    int64_t end = 0;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok ||
        argc != (cache ? 1u : 3u) ||
        napi_get_value_int32(env, args[cache ? 0 : 1], &tmp) != napi_ok || tmp < 3 ||
        (!cache && (napi_get_value_int32(env, args[0], &raw) != napi_ok ||
                    napi_get_value_int64(env, args[2], &end) != napi_ok ||
                    raw < 3 || raw == tmp || end < 13))) {
        napi_throw_type_error(env, NULL, "Invalid recording descriptors or offset");
        return NULL;
    }
    Request *r = calloc(1, sizeof(*r));
    if (!r) {
        napi_throw_error(env, NULL, "Cannot allocate recording sync");
        return NULL;
    }
    r->end = end;
    r->original = cache ? -1 : fcntl(raw, F_DUPFD_CLOEXEC, 3);
    r->part = fcntl(tmp, F_DUPFD_CLOEXEC, 3);
    if ((!cache && r->original < 0) || r->part < 0 ||
        napi_create_string_utf8(env, "caibo:live-index", NAPI_AUTO_LENGTH, &label) != napi_ok ||
        napi_create_promise(env, &r->result, &promise) != napi_ok ||
        napi_create_async_work(env, NULL, label, execute, complete, r, &r->work) != napi_ok ||
        napi_queue_async_work(env, r->work) != napi_ok) {
        if (r->work) napi_delete_async_work(env, r->work);
        release_files(r);
        free(r);
        napi_throw_error(env, NULL, "Cannot schedule recording sync");
        return NULL;
    }
    return promise;
}

static napi_value fence(napi_env env, napi_callback_info info) {
    return schedule(env, info, 0);
}

static napi_value stage(napi_env env, napi_callback_info info) {
    return schedule(env, info, 1);
}

static napi_value init(napi_env env, napi_value exports) {
    napi_value fn;
    if (napi_create_function(env, "fence", NAPI_AUTO_LENGTH, fence, NULL, &fn) != napi_ok ||
        napi_set_named_property(env, exports, "fence", fn) != napi_ok ||
        napi_create_function(env, "stage", NAPI_AUTO_LENGTH, stage, NULL, &fn) != napi_ok ||
        napi_set_named_property(env, exports, "stage", fn) != napi_ok) return NULL;
    return exports;
}

NAPI_MODULE(caibo_live_sync, init)
