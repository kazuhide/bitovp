// SPDX-License-Identifier: MIT
#ifndef VMAF_ACCELERATOR_OFFICIAL_VMAF_ADAPTER_H
#define VMAF_ACCELERATOR_OFFICIAL_VMAF_ADAPTER_H

#include <libvmaf/model.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* The only translation unit depending on libvmaf's private layout is the
 * accompanying C file, built against revision 74f930d17de8c58e7c2ce55e2b897b0030ebd8ef.
 * Descriptors borrow their values only for the duration of each callback. */
enum VmafAcceleratorOracleOptionType {
    VMAF_ACCELERATOR_ORACLE_BOOL, VMAF_ACCELERATOR_ORACLE_INT,
    VMAF_ACCELERATOR_ORACLE_DOUBLE, VMAF_ACCELERATOR_ORACLE_STRING
};
struct VmafAcceleratorOracleOption {
    enum VmafAcceleratorOracleOptionType type;
    int integer_value;
    double double_value;
    const char *string_value;
};
struct VmafAcceleratorOracleDescriptionCallbacks {
    int (*begin)(void *cookie, const char *extractor);
    int (*option)(void *cookie, const char *key,
                  const struct VmafAcceleratorOracleOption *value);
    int (*feature)(void *cookie, const char *base, const char *canonical,
                   int required);
    int (*end)(void *cookie);
};
struct VmafAcceleratorOracleKeyValue { const char *key, *value; };

int vmaf_accelerator_oracle_load_model_bytes(VmafModel **model, VmafModelConfig *config,
    const char *bytes, size_t size);
int vmaf_accelerator_oracle_model_requires_conversion(const VmafModel *model);
int vmaf_accelerator_oracle_describe_model(VmafModel *model,
    const struct VmafAcceleratorOracleDescriptionCallbacks *callbacks, void *cookie);
int vmaf_accelerator_oracle_describe_psnr(
    const struct VmafAcceleratorOracleDescriptionCallbacks *callbacks, void *cookie);
int vmaf_accelerator_oracle_describe_feature(const char *extractor,
    const struct VmafAcceleratorOracleKeyValue *options, size_t option_count,
    const struct VmafAcceleratorOracleDescriptionCallbacks *callbacks, void *cookie);
/* Rejects unknown extractor/option keys rather than the official overload's
 * otherwise silent no-op. Values still pass through the official option parser. */
int vmaf_accelerator_oracle_override_model(VmafModel *model, const char *extractor,
    const struct VmafAcceleratorOracleKeyValue *options, size_t option_count);

#ifdef __cplusplus
}
#endif
#endif
