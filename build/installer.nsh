# Versions up to 0.9.0 were installed with an uninstaller that refuses to start, which made every
# update fail. This puts the working one in its place before the update uses it.
!macro repairOldUninstaller ROOT_KEY
  ReadRegStr $R0 ${ROOT_KEY} "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $R0 != ""
  ${andIf} ${FileExists} "$R0\${UNINSTALL_FILENAME}"
    CopyFiles /SILENT "$PLUGINSDIR\working-uninstaller.exe" "$R0\${UNINSTALL_FILENAME}"
  ${endIf}
!macroend

!macro customInit
  InitPluginsDir
  File "/oname=$PLUGINSDIR\working-uninstaller.exe" "${UNINSTALLER_OUT_FILE}"
  !insertmacro repairOldUninstaller HKEY_CURRENT_USER
  !insertmacro repairOldUninstaller HKEY_LOCAL_MACHINE
  # Without administrator rights the second copy can fail. The installer runs this again with them.
  ClearErrors
!macroend
