# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Deny network sockets in the worker and all parser subprocesses on Linux."""

import ctypes as ct
import errno


def block_network():
    lib = ct.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [ct.c_uint32]
    lib.seccomp_init.restype = ct.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = [ct.c_char_p]
    lib.seccomp_rule_add.argtypes = [ct.c_void_p, ct.c_uint32, ct.c_int, ct.c_uint]
    lib.seccomp_load.argtypes = [ct.c_void_p]
    lib.seccomp_release.argtypes = [ct.c_void_p]
    allow = 0x7FFF0000
    deny = 0x00050000 | errno.EPERM
    ctx = lib.seccomp_init(allow)
    if not ctx:
        raise RuntimeError("Cannot initialize the network guard")
    try:
        for name in (
            b"socket",
            b"connect",
            b"bind",
            b"listen",
            b"accept",
            b"accept4",
            b"io_uring_setup",
        ):
            nr = lib.seccomp_syscall_resolve_name(name)
            if nr >= 0 and lib.seccomp_rule_add(ctx, deny, nr, 0):
                raise RuntimeError("Cannot configure the network guard")
        if lib.seccomp_load(ctx):
            raise RuntimeError("Cannot apply the network guard")
    finally:
        lib.seccomp_release(ctx)
