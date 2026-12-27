FROM caddy:2-alpine
# Railway bills memory by the minute, so clean up often instead of growing
ENV GOMEMLIMIT=24MiB GOGC=40
COPY Caddyfile /etc/caddy/Caddyfile
COPY index.html research.html style.css maneet-mehta-resume.pdf robots.txt /srv/
