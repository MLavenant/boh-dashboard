@echo off
REM Weekly Approval email to Takuma via local Outlook (PC on, Outlook profile signed in).
cd /d "%~dp0"
if not exist logs mkdir logs
echo ===== Approval newsletter start %DATE% %TIME% =====>> logs\approval-newsletter.txt
node send-approval-newsletter.cjs >> logs\approval-newsletter.txt 2>&1
set ERR=%ERRORLEVEL%
echo ===== Approval newsletter end %DATE% %TIME% exit=%ERR% =====>> logs\approval-newsletter.txt
exit /b %ERR%
