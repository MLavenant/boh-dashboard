$ErrorActionPreference = 'Continue'
Set-Location 'C:\Users\MatthiasLavenant\Documents\boh-dashboard'
node .\send-weekly-flash-email.cjs >> 'C:\Users\MatthiasLavenant\Documents\boh-dashboard\weekly-flash-email.log' 2>&1
exit $LASTEXITCODE
