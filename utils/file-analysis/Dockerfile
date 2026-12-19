# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
WORKDIR /code
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/opt/vendor TZ=UTC
COPY vendor/logparser/ /opt/logparser/
COPY vendor/python/ /opt/vendor/
COPY worker/ /code/
COPY verify.py /code/verify.py
RUN python -B verify.py /opt/logparser && chmod -R a+rX /opt/logparser /opt/vendor /code
USER 10001:10001
ENTRYPOINT ["python","-B","/code/worker.py"]
