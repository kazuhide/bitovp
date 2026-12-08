FROM python:3.13-alpine@sha256:758d04216452bb905dc25d2c34792b88c111eb4306b754a4cabb655293fca8a5
WORKDIR /app
COPY gateway.py .
USER 65534:65534
EXPOSE 8080
ENTRYPOINT ["python", "-IB", "/app/gateway.py"]
