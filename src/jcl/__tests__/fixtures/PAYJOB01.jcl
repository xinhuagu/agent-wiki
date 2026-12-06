//PAYJOB01 JOB (ACCT01),'PAYROLL RUN',CLASS=A,MSGCLASS=X,              00010000
//             NOTIFY=&SYSUID                                           00020000
//*------------------------------------------------------------------*
//* NIGHTLY PAYROLL: EXTRACT, CALCULATE, REPORT
//*------------------------------------------------------------------*
//JOBLIB   DD DSN=PROD.PAYROLL.LOADLIB,DISP=SHR
//         SET HLQ=PROD
//STEP010  EXEC PGM=PAYEXTR
//EMPIN    DD DSN=&HLQ..PAYROLL.EMPLOYEE,DISP=SHR
//EXTOUT   DD DSN=&&EXTRACT,DISP=(NEW,PASS),
//            UNIT=SYSDA,SPACE=(CYL,(10,5))
//SYSOUT   DD SYSOUT=*
//STEP020  EXEC PGM=PAYCALC,COND=(4,LT)
//INFILE   DD DSN=*.STEP010.EXTOUT,DISP=(OLD,DELETE)
//MASTER   DD DSN=&HLQ..PAYROLL.MASTER(+1),
//            DISP=(NEW,CATLG,DELETE)
//SYSIN    DD *
  RATE=0.21
  YEAR=2026
/*
//         IF (STEP020.RC = 0) THEN
//STEP030  EXEC PAYRPT,ENV=PROD
//RPT.REPORT DD SYSOUT=A
//         ENDIF
//
